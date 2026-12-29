// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import type { BasePaperRowDto } from "../src/client/paperforge-client";

// EditorSuggest mock exposes scope/suggestions/close/context for Tab and
// close tests; registerDomEvent stays off this class so host fallback is tested.
vi.mock("obsidian", () => ({
  Notice: function Notice() {},
  MarkdownView: class MarkdownView {},
  EditorSuggest: class EditorSuggest {
    context: unknown = null;
    limit = 15;
    scope: { calls: unknown[][]; register: (...args: unknown[]) => void };
    suggestions: {
      useSelectedItem: (...args: unknown[]) => boolean | undefined;
    };
    close: () => void;
    constructor(public app: unknown) {
      const self = this;
      this.scope = {
        calls: [],
        register: (...args: unknown[]) => {
          self.scope.calls.push(args);
        },
      };
      this.suggestions = { useSelectedItem: () => undefined };
      this.close = () => undefined;
    }
    onTrigger() {
      return null;
    }
    async getSuggestions() {
      return [];
    }
    renderSuggestion() {}
    selectSuggestion() {}
  },
  SuggestModal: class SuggestModal<T> {
    limit = 50;
    constructor(public app: unknown) {}
    setPlaceholder() {}
    setInstructions() {}
    getSuggestions(_q: string): T[] {
      return [];
    }
    renderSuggestion(_v: T, _el: HTMLElement) {}
    onChooseSuggestion(_v: T, _evt: MouseEvent | KeyboardEvent) {}
  },
}));

import {
  PaperForgeCitationSuggest,
  CITATION_EMPTY_KEY,
  CITATION_LOADING_KEY,
  citationLoadingRow,
} from "../src/views/citation-suggest";
import { formatCitationToken } from "../src/views/quick-switcher";
import type { CitationSuggestHost } from "../src/views/citation-suggest";

type Row = BasePaperRowDto & { citation_key?: string };

function makeRow(over: Partial<Row> & { zotero_key: string }): Row {
  return {
    title: "Default Title",
    first_author: "Smith",
    year: "2024",
    journal: "Radiology",
    impact_factor: "1.0",
    domain: "Stroke",
    collections: [],
    has_pdf: true,
    do_ocr: false,
    analyze: false,
    ocr_status: "done",
    deep_reading_status: "done",
    main_note_path: "",
    user_ann_count: 0,
    agent_ann_count: 0,
    memory_facet_count: 0,
    memory_updated_at: "",
    needs_diagnostic: false,
    ...over,
  };
}

const app = {} as unknown as App;

function makeEditor(line: string | string[]) {
  const lines = Array.isArray(line) ? line : [line];
  return {
    getLine: (n: number) => lines[n] ?? "",
    getValue: () => lines.join("\n"),
    replaceRange: vi.fn(),
  };
}

function makeSuggest(rows: Record<string, Row>) {
  const host: CitationSuggestHost = {
    getBaseSnapshotCache: () => ({ seq: 1, updated_at: "", rows }) as never,
  };
  return new PaperForgeCitationSuggest(app, host);
}

describe("PaperForgeCitationSuggest.onTrigger", () => {
  const suggest = makeSuggest({});
  const cases: [string, number, { ch: number; query: string } | null][] = [
    ["[@", 2, { ch: 0, query: "" }],
    ["[@lin", 5, { ch: 0, query: "lin" }],
    ["See [@cartilage", 16, { ch: 4, query: "cartilage" }],
    ["plain text", 10, null],
    ["[@lin2025] ", 11, null],
  ];
  it.each(cases)("line=%j cursor=%i → %j", (line, ch, expected) => {
    const editor = makeEditor(line) as never;
    const result = suggest.onTrigger({ line: 0, ch }, editor);
    if (expected === null) {
      expect(result).toBeNull();
    } else {
      expect(result).toEqual({
        start: { line: 0, ch: expected.ch },
        end: { line: 0, ch },
        query: expected.query,
      });
    }
  });
});

describe("PaperForgeCitationSuggest.getSuggestions", () => {
  it("empty query returns up to 15 rows, year desc", async () => {
    const rows: Record<string, Row> = {};
    for (let i = 0; i < 20; i++) {
      rows[`K${i}`] = makeRow({
        zotero_key: `K${i}`,
        year: String(2000 + i),
        title: `Paper ${i}`,
      });
    }
    const suggest = makeSuggest(rows);
    const out = await suggest.getSuggestions({ query: "" } as never);
    expect(out).toHaveLength(15);
    expect(out[0].year).toBe("2019");
  });

  it("ranks prefix citation_key match above title/author substring", async () => {
    const rows: Record<string, Row> = {
      A: makeRow({
        zotero_key: "AAAA",
        citation_key: "lin2024cartilage",
        title: "Unrelated title",
        first_author: "Jones",
      }),
      B: makeRow({
        zotero_key: "BBBB",
        citation_key: "smith2023",
        title: "All about lin cartilage repair",
        first_author: "Lin, Wei",
      }),
    };
    const suggest = makeSuggest(rows);
    const out = await suggest.getSuggestions({ query: "lin" } as never);
    expect(out.map((r) => r.zotero_key)).toEqual(["AAAA", "BBBB"]);
  });

  it("matches exact and includes citekey, and falls back to zotero_key", async () => {
    const rows: Record<string, Row> = {
      A: makeRow({
        zotero_key: "AAAA",
        citation_key: "lin2024cartilage",
        title: "Other",
      }),
      B: makeRow({ zotero_key: "ZZLIN99", title: "Other" }),
    };
    const suggest = makeSuggest(rows);
    expect(
      (
        await suggest.getSuggestions({ query: "lin2024cartilage" } as never)
      ).map((r) => r.zotero_key)
    ).toEqual(["AAAA"]);
    // includes-match on citation_key (A) still beats includes on zotero_key fallback (B) by year tiebreak only if equal; both score 70, year equal -> title equal -> stable order kept as A,B by insertion.
    const inc = await suggest.getSuggestions({ query: "2024cart" } as never);
    expect(inc.map((r) => r.zotero_key)).toContain("AAAA");
    const fallback = await suggest.getSuggestions({
      query: "zzlin99",
    } as never);
    expect(fallback.map((r) => r.zotero_key)).toEqual(["ZZLIN99"]);
  });

  it("falls back to _baseSnapshotCache when getter absent", async () => {
    const row = makeRow({ zotero_key: "ZZZZ", title: "Fallback Paper" });
    const host: CitationSuggestHost = {
      _baseSnapshotCache: {
        seq: 1,
        updated_at: "",
        rows: { ZZZZ: row },
      } as never,
    };
    const suggest = new PaperForgeCitationSuggest(app, host);
    const out = await suggest.getSuggestions({ query: "Fallback" } as never);
    expect(out).toHaveLength(1);
  });

  it("refreshes an empty/null snapshot once and then suggests", async () => {
    const row = makeRow({
      zotero_key: "K1",
      citation_key: "lin2024",
      title: "Refreshed Paper",
    });
    let snap: unknown = null;
    const refresh = vi.fn(async () => {
      snap = { seq: 1, updated_at: "", rows: { K1: row } };
      return snap;
    });
    const host: CitationSuggestHost = {
      getBaseSnapshotCache: () => snap as never,
      refreshBaseSnapshot: refresh,
    };
    const suggest = new PaperForgeCitationSuggest(app, host);
    const out = await suggest.getSuggestions({ query: "lin" } as never);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(out.map((r) => r.zotero_key)).toEqual(["K1"]);
  });

  it("refreshes a zero-row snapshot, and works without refreshBaseSnapshot", async () => {
    const row = makeRow({ zotero_key: "K2", title: "Zero Rows Paper" });
    let snap: unknown = { seq: 1, updated_at: "", rows: {} };
    const refresh = vi.fn(async () => {
      snap = { seq: 2, updated_at: "", rows: { K2: row } };
      return snap;
    });
    const host: CitationSuggestHost = {
      getBaseSnapshotCache: () => snap as never,
      refreshBaseSnapshot: refresh,
    };
    const suggest = new PaperForgeCitationSuggest(app, host);
    expect(
      await suggest.getSuggestions({ query: "Zero" } as never)
    ).toHaveLength(1);
    expect(refresh).toHaveBeenCalledTimes(1);

    const bare = new PaperForgeCitationSuggest(app, {
      getBaseSnapshotCache: () => null,
    });
    const bareOut = await bare.getSuggestions({ query: "x" } as never);
    expect(bareOut).toHaveLength(1);
    expect(bareOut[0].zotero_key).toBe(CITATION_EMPTY_KEY);
  });
});

describe("PaperForgeCitationSuggest.renderSuggestion", () => {
  it("renders item with key, title, meta and no inline styles", () => {
    const suggest = makeSuggest({});
    const row = makeRow({
      zotero_key: "LIN2025X",
      citation_key: "lin2025cartilage",
      title: "Cartilage Repair Advances",
      first_author: "Lin, Wei",
      year: "2025",
      journal: "Radiology",
    });
    const wrap = document.createElement("div");
    const el = document.createElement("div");
    wrap.appendChild(el);
    suggest.renderSuggestion(row, el);

    const item = wrap.querySelector(".pf-cite-suggest-item");
    expect(item).not.toBeNull();
    expect(item!.querySelector(".pf-cite-suggest-key")!.textContent).toContain(
      "lin2025cartilage"
    );
    expect(item!.querySelector(".pf-cite-suggest-title")!.textContent).toBe(
      "Cartilage Repair Advances"
    );
    const meta = item!.querySelector(".pf-cite-suggest-meta")!.textContent!;
    expect(meta).toContain("Lin, Wei");
    expect(meta).toContain("2025");
    expect(meta).toContain("Radiology");
    // No inline styles on the item or any rendered child.
    for (const node of [item!, ...item!.querySelectorAll("*")]) {
      expect((node as HTMLElement).getAttribute("style")).toBeNull();
    }
  });
});

describe("PaperForgeCitationSuggest.selectSuggestion", () => {
  it("inserts citation_key token, not the note wikilink", () => {
    const row = makeRow({
      zotero_key: "LIN2025X",
      citation_key: "lin2025cartilage",
      main_note_path: "Literature/Lin 2025 Cartilage.md",
    });
    const suggest = makeSuggest({});
    const editor = makeEditor("See [@lin");
    const start = { line: 0, ch: 4 };
    const end = { line: 0, ch: 10 };
    (suggest as unknown as { context: unknown }).context = {
      editor,
      start,
      end,
      query: "lin",
      file: null,
    };
    suggest.selectSuggestion(row);
    expect(editor.replaceRange).toHaveBeenCalledWith(
      formatCitationToken(row),
      start,
      end
    );
    expect(editor.replaceRange).toHaveBeenCalledWith(
      "[@lin2025cartilage]",
      start,
      end
    );
  });

  it("falls back to zotero_key token when citation_key is absent", () => {
    const row = makeRow({
      zotero_key: "LIN2025X",
      main_note_path: "Literature/Lin 2025 Cartilage.md",
    });
    const suggest = makeSuggest({});
    const editor = makeEditor("See [@lin");
    const start = { line: 0, ch: 4 };
    const end = { line: 0, ch: 10 };
    (suggest as unknown as { context: unknown }).context = {
      editor,
      start,
      end,
      query: "lin",
      file: null,
    };
    suggest.selectSuggestion(row);
    expect(editor.replaceRange).toHaveBeenCalledWith("[@LIN2025X]", start, end);
  });

  it("consumes Obsidian's auto-inserted closing bracket so no `]]` is left behind", () => {
    const row = makeRow({
      zotero_key: "LIN2025X",
      citation_key: "lin2025cartilage",
      main_note_path: "Literature/Lin 2025 Cartilage.md",
    });
    const suggest = makeSuggest({});
    // User typed `[` (auto-paired to `[]`), then `@lin` with cursor before `]`.
    const editor = makeEditor("See [@lin]");
    const start = { line: 0, ch: 4 };
    const end = { line: 0, ch: 9 };
    (suggest as unknown as { context: unknown }).context = {
      editor,
      start,
      end,
      query: "lin",
      file: null,
    };
    suggest.selectSuggestion(row);
    expect(editor.replaceRange).toHaveBeenCalledWith(
      "[@lin2025cartilage]",
      start,
      { line: 0, ch: 10 }
    );
  });
});

describe("PaperForgeCitationSuggest.onTrigger non-prose suppression", () => {
  const suggest = makeSuggest({});
  const cases: [string, string[], number, number][] = [
    // [name, lines, line, ch] all must be suppressed (null)
    ["fenced code block ```", ["```", "See [@lin", "```"], 1, 10],
    ["fenced code block ~~~", ["~~~ts", "See [@lin", "~~~"], 1, 10],
    ["YAML frontmatter", ["---", "title: [@lin", "---", "body"], 1, 13],
    ["inline code", ["See `code [@lin`"], 0, 15],
    ["inline math", ["See $x [@lin"], 0, 13],
    ["display math", ["See $$x [@lin"], 0, 14],
  ];
  it.each(cases)("suppresses in %s", (_name, lines, line, ch) => {
    const editor = makeEditor(lines) as never;
    expect(suggest.onTrigger({ line, ch }, editor)).toBeNull();
  });

  it("still triggers in normal prose", () => {
    const editor = makeEditor("See [@lin") as never;
    expect(suggest.onTrigger({ line: 0, ch: 10 }, editor)).toEqual({
      start: { line: 0, ch: 4 },
      end: { line: 0, ch: 10 },
      query: "lin",
    });
  });

  it("triggers after a closed fence and after closed inline code", () => {
    const fenced = makeEditor(["```", "code", "```", "See [@lin"]) as never;
    expect(suggest.onTrigger({ line: 3, ch: 10 }, fenced)).not.toBeNull();
    const inline = makeEditor("Use `code` then [@lin") as never;
    expect(suggest.onTrigger({ line: 0, ch: 21 }, inline)).not.toBeNull();
  });
});

describe("PaperForgeCitationSuggest Tab acceptance (CITE-008)", () => {
  function tabHandler(suggest: PaperForgeCitationSuggest) {
    const scope = (suggest as any).scope;
    expect(scope.calls).toHaveLength(1);
    expect(scope.calls[0][0]).toEqual([]);
    expect(scope.calls[0][1]).toBe("Tab");
    return scope.calls[0][2] as (evt: any) => boolean | undefined;
  }

  function suggestWithContext() {
    const suggest = makeSuggest({});
    (suggest as any).context = {
      editor: makeEditor("See [@lin"),
      start: { line: 0, ch: 4 },
      end: { line: 0, ch: 10 },
      query: "lin",
      file: null,
    };
    const useSelectedItem = vi.fn();
    (suggest as any).suggestions = { useSelectedItem };
    return { suggest, useSelectedItem };
  }

  it("Tab handler accepts the selected item and consumes the key", () => {
    const { suggest, useSelectedItem } = suggestWithContext();
    useSelectedItem.mockReturnValue(true);
    const evt = { isComposing: false } as KeyboardEvent;
    expect(tabHandler(suggest)(evt)).toBe(false);
    expect(useSelectedItem).toHaveBeenCalledWith(evt);
  });

  it("Tab handler does not swallow Tab when useSelectedItem declines", () => {
    const { suggest, useSelectedItem } = suggestWithContext();
    useSelectedItem.mockReturnValue(false);
    const evt = { isComposing: false } as KeyboardEvent;
    expect(tabHandler(suggest)(evt)).toBe(true);
    expect(useSelectedItem).toHaveBeenCalledWith(evt);
  });

  it("Tab handler ignores IME-composing events without consuming Tab", () => {
    const { suggest, useSelectedItem } = suggestWithContext();
    useSelectedItem.mockReturnValue(true);
    const evt = { isComposing: true } as KeyboardEvent;
    expect(tabHandler(suggest)(evt)).toBe(true);
    expect(useSelectedItem).not.toHaveBeenCalled();
  });

  it("Tab handler does not intercept when there is no context", () => {
    const suggest = makeSuggest({});
    const useSelectedItem = vi.fn();
    (suggest as any).suggestions = { useSelectedItem };
    const evt = { isComposing: false } as KeyboardEvent;
    expect(tabHandler(suggest)(evt)).not.toBe(false);
    expect(useSelectedItem).not.toHaveBeenCalled();
  });
});

describe("PaperForgeCitationSuggest IME guard (CITE-009)", () => {
  it("onTrigger returns null while composing, resumes after compositionend", () => {
    const handlers: { [k: string]: () => void } = {};
    const host: CitationSuggestHost = {
      getBaseSnapshotCache: () =>
        ({ seq: 1, updated_at: "", rows: {} }) as never,
      registerDomEvent: (_el, type, cb) => {
        handlers[type] = cb;
      },
    };
    const suggest = new PaperForgeCitationSuggest(app, host);
    const editor = makeEditor("See [@lin") as never;
    expect(suggest.onTrigger({ line: 0, ch: 10 }, editor)).not.toBeNull();
    handlers["compositionstart"]();
    expect(suggest.onTrigger({ line: 0, ch: 10 }, editor)).toBeNull();
    handlers["compositionend"]();
    expect(suggest.onTrigger({ line: 0, ch: 10 }, editor)).not.toBeNull();
  });

  it("onTrigger returns null when editor cm is composing", () => {
    const suggest = makeSuggest({});
    const editor = {
      ...makeEditor("See [@lin"),
      cm: { composing: true },
    } as never;
    expect(suggest.onTrigger({ line: 0, ch: 10 }, editor)).toBeNull();
  });
});

describe("PaperForgeCitationSuggest selectSuggestion close and cursor", () => {
  it("calls close, inserts token, sets cursor and focuses editor", () => {
    const row = makeRow({
      zotero_key: "LIN2025X",
      citation_key: "lin2025cartilage",
    });
    const suggest = makeSuggest({});
    const editor = {
      ...makeEditor("See [@lin"),
      setCursor: vi.fn(),
      focus: vi.fn(),
    };
    const start = { line: 0, ch: 4 };
    const end = { line: 0, ch: 10 };
    (suggest as any).context = { editor, start, end, query: "lin", file: null };
    const close = vi.fn();
    (suggest as any).close = close;
    suggest.selectSuggestion(row);
    expect(close).toHaveBeenCalledTimes(1);
    expect(editor.replaceRange).toHaveBeenCalledWith(
      "[@lin2025cartilage]",
      start,
      end
    );
    expect(editor.setCursor).toHaveBeenCalledWith({
      line: 0,
      ch: 4 + "[@lin2025cartilage]".length,
    });
    expect(editor.focus).toHaveBeenCalledTimes(1);
  });

  it("calls close even without context", () => {
    const suggest = makeSuggest({});
    const close = vi.fn();
    (suggest as any).close = close;
    (suggest as any).context = null;
    suggest.selectSuggestion(makeRow({ zotero_key: "K1" }));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("selecting the loading sentinel closes without inserting", () => {
    const suggest = makeSuggest({});
    const editor = makeEditor("See [@lin");
    (suggest as any).context = {
      editor,
      start: { line: 0, ch: 4 },
      end: { line: 0, ch: 10 },
      query: "lin",
      file: null,
    };
    const close = vi.fn();
    (suggest as any).close = close;
    suggest.selectSuggestion(citationLoadingRow());
    expect(close).toHaveBeenCalledTimes(1);
    expect(editor.replaceRange).not.toHaveBeenCalled();
  });
});

describe("PaperForgeCitationSuggest first-use async snapshot", () => {
  it("warms the snapshot at construction when rows are empty", () => {
    const refresh = vi.fn(async () => null);
    const host: CitationSuggestHost = {
      getBaseSnapshotCache: () => null,
      refreshBaseSnapshot: refresh,
    };
    new PaperForgeCitationSuggest(app, host);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("returns the loading sentinel (not empty) while the first refresh is still pending", async () => {
    vi.useFakeTimers();
    try {
      const pending = new Promise<never>(() => undefined);
      const host: CitationSuggestHost = {
        getBaseSnapshotCache: () => null,
        refreshBaseSnapshot: () => pending,
      };
      const suggest = new PaperForgeCitationSuggest(app, host);
      const outPromise = suggest.getSuggestions({ query: "" } as never);
      await vi.advanceTimersByTimeAsync(600);
      const out = await outPromise;
      expect(out).toHaveLength(1);
      expect(out[0].zotero_key).toBe(CITATION_LOADING_KEY);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns real rows when the first refresh resolves within the window", async () => {
    const row = makeRow({
      zotero_key: "K9",
      citation_key: "lin2025",
      title: "Late Paper",
    });
    let snap: unknown = null;
    const host: CitationSuggestHost = {
      getBaseSnapshotCache: () => snap as never,
      refreshBaseSnapshot: async () => {
        snap = { seq: 1, updated_at: "", rows: { K9: row } };
        return snap;
      },
    };
    const suggest = new PaperForgeCitationSuggest(app, host);
    const out = await suggest.getSuggestions({ query: "lin" } as never);
    expect(out.map((r) => r.zotero_key)).toEqual(["K9"]);
  });
});
