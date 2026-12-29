// @vitest-environment jsdom
import "obsidian-test-mocks/jest-setup";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { Component, MarkdownRenderer } from "obsidian";
import { setLanguage } from "../src/i18n";
import { LAYER_PRIORITY, LayerStack } from "../src/uikit/layer-stack";
import {
  PaperForgePdfView,
  type PdfAnnotationDto,
} from "../src/views/pdf-annotator";
import {
  ResearchRecordCaptureModal,
  ResearchRecordModal,
} from "../src/views/research-record";
import { VersionRestoreModal } from "../src/views/version-restore-modal";

const unloadedCount = { total: 0 };

beforeAll(() => {
  const win = globalThis.document?.defaultView;
  const proto = win?.HTMLElement?.prototype as unknown as Record<
    string,
    unknown
  >;
  if (!proto) return;
  const polyfill = (key: string, fn: unknown) => {
    if (!(key in proto)) proto[key] = fn;
  };
  polyfill("empty", function (this: HTMLElement) {
    this.innerHTML = "";
  });
  polyfill("addClass", function (this: HTMLElement, ...cls: string[]) {
    this.classList.add(...cls);
  });
  polyfill("removeClass", function (this: HTMLElement, ...cls: string[]) {
    this.classList.remove(...cls);
  });
  polyfill(
    "toggleClass",
    function (this: HTMLElement, cls: string, force?: boolean) {
      this.classList.toggle(cls, force);
    }
  );
  polyfill("setText", function (this: HTMLElement, text: string) {
    this.textContent = text;
  });
  polyfill(
    "createDiv",
    function (this: HTMLElement, opts?: Record<string, unknown>) {
      return (this as any).createEl("div", opts);
    }
  );
  polyfill(
    "createEl",
    function (this: HTMLElement, tag: string, opts?: Record<string, unknown>) {
      const el = this.ownerDocument.createElement(tag);
      if (opts?.cls) {
        for (const c of String(opts.cls).split(/\s+/).filter(Boolean)) {
          el.classList.add(c);
        }
      }
      if (opts?.text !== undefined) el.textContent = String(opts.text);
      if (opts?.type) (el as HTMLButtonElement).type = String(opts.type);
      if (opts?.placeholder) {
        (el as HTMLInputElement).placeholder = String(opts.placeholder);
      }
      if (opts?.attr && typeof opts.attr === "object") {
        for (const [k, v] of Object.entries(
          opts.attr as Record<string, unknown>
        )) {
          el.setAttribute(k, String(v));
        }
      }
      this.appendChild(el);
      return el;
    }
  );
});

beforeEach(() => {
  setLanguage("en");
  document.body.innerHTML = "";
  unloadedCount.total = 0;
  vi.restoreAllMocks();
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makePdfView(clientOverrides: Record<string, unknown> = {}) {
  const listeners = new Map<string, Array<(payload?: unknown) => void>>();
  const triggered: Array<{ event: string; payload?: unknown }> = [];
  const layerStack = new LayerStack();
  const app = {
    workspace: {
      on: vi.fn((ev: string, cb: (payload?: unknown) => void) => {
        const list = listeners.get(ev) ?? [];
        list.push(cb);
        listeners.set(ev, list);
        return { ev, cb };
      }),
      offref: vi.fn(),
      trigger: vi.fn((event: string, payload?: unknown) => {
        triggered.push({ event, payload });
      }),
    },
    vault: {
      adapter: {
        getResourcePath: (p: string) => p,
      },
    },
  };
  const client = {
    listAnnotations: vi.fn(async () => []),
    addAnnotation: vi.fn(async (_k: string, input: any) => ({
      ann_id: "ann_new",
      paper_id: _k,
      author: "user",
      lens: "",
      grounding_tier: "manual",
      ...input,
    })),
    updateAnnotation: vi.fn(async (_k: string, id: string, patch: any) => ({
      ann_id: id,
      paper_id: _k,
      page: 1,
      rects: [[0.1, 0.1, 0.3, 0.2]],
      kind: "highlight",
      color: patch.color ?? "yellow",
      comment: patch.comment ?? "",
      intent: patch.intent ?? "general",
      exact_text: "",
      tags: patch.tags,
      style: patch.style,
    })),
    deleteAnnotation: vi.fn(async () => ({ deleted: true })),
    adoptAnnotation: vi.fn(async (_k: string, id: string) => ({
      ann_id: id,
      paper_id: _k,
      page: 1,
      rects: [[0.1, 0.1, 0.3, 0.2]],
      kind: "highlight",
      color: "yellow",
      author: "user",
      comment: "adopted",
      intent: "general",
      exact_text: "hello",
    })),
    clearAgentAnnotations: vi.fn(async () => ({ deleted_count: 1 })),
    ...clientOverrides,
  };
  const plugin = {
    settings: {},
    layerStack,
    getClient: () => client,
  };
  const view = new PaperForgePdfView({} as any, plugin as any);
  (view as any).app = app;
  (view as any).contentEl = document.createElement("div");
  document.body.appendChild((view as any).contentEl);
  const applyHighlights = vi.fn();
  const reconstructMounted = { value: true };
  (view as any)._reconstructReader = {
    isMounted: () => reconstructMounted.value,
    applyHighlights,
    unmount: vi.fn(),
  };
  (view as any)._state = { paperKey: "PAPER_A" };
  (view as any)._loadVersion = 1;
  (view as any)._refreshOverlays = vi.fn();
  (view as any)._renderSidebarBody = vi.fn();
  return {
    view,
    client,
    layerStack,
    listeners,
    triggered,
    applyHighlights,
    reconstructMounted,
  };
}

describe("Wave 2 — pdf-annotator.ts closed-loop fixes", () => {
  it("GAP-ANNO-08: drops stale _reloadAnnotationsOnly results on rapid paper switch and syncs Reconstruct & Companion", async () => {
    const reqA = deferred<PdfAnnotationDto[]>();
    const reqB = deferred<PdfAnnotationDto[]>();
    const listAnnotations = vi.fn((key: string) =>
      key === "PAPER_A" ? reqA.promise : reqB.promise
    );
    const { view, applyHighlights, triggered } = makePdfView({
      listAnnotations,
    });

    const pA = (view as any)._reloadAnnotationsOnly();
    // Rapid switch to PAPER_B before PAPER_A resolves
    (view as any)._state.paperKey = "PAPER_B";
    (view as any)._loadVersion = 2;
    const pB = (view as any)._reloadAnnotationsOnly();

    reqB.resolve([
      {
        ann_id: "ann_b",
        paper_id: "PAPER_B",
        page: 1,
        rects: [[0.1, 0.1, 0.4, 0.2]],
        kind: "highlight",
        color: "green",
        exact_text: "from B",
        comment: "B note",
        intent: "general",
      } as PdfAnnotationDto,
    ]);
    await pB;

    // Now stale PAPER_A arrives — must NOT overwrite PAPER_B
    reqA.resolve([
      {
        ann_id: "ann_a",
        paper_id: "PAPER_A",
        page: 1,
        rects: [[0.1, 0.1, 0.4, 0.2]],
        kind: "highlight",
        color: "yellow",
        exact_text: "from A",
        comment: "A note",
        intent: "general",
      } as PdfAnnotationDto,
    ]);
    await pA;

    expect((view as any)._annotations.map((a: any) => a.ann_id)).toEqual([
      "ann_b",
    ]);
    expect(applyHighlights).toHaveBeenCalledTimes(1);
    expect(
      triggered.some(
        (e) => e.event === "paperforge:pdf-state" && e.payload !== undefined
      )
    ).toBe(true);
  });

  it("GAP-ANNO-08: handles state-changed for Reconstruct-only view when _doc is null and clears empty highlights", async () => {
    const listAnnotations = vi.fn(async () => []);
    const { view, listeners, applyHighlights } = makePdfView({
      listAnnotations,
    });
    (view as any)._doc = null;
    (view as any)._surfaceMode = "reconstruct";
    (view as any)._subscribeStateChanges();
    vi.useFakeTimers();
    try {
      const cbs = listeners.get("paperforge:state-changed") ?? [];
      expect(cbs.length).toBe(1);
      cbs[0]({ changedKeys: ["PAPER_A"], assetsChanged: true });
      vi.advanceTimersByTime(300);
      await vi.waitFor(() => {
        expect(listAnnotations).toHaveBeenCalledWith("PAPER_A");
        expect(applyHighlights).toHaveBeenCalledWith([]);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("GAP-ANNO-10: preserves AI metadata across delete->undo, remaps ann_id for earlier create entries, and guards _undoInFlight", async () => {
    const addReq = deferred<PdfAnnotationDto>();
    const deleteAnnotation = vi.fn(async () => ({ deleted: true }));
    const addAnnotation = vi.fn(() => addReq.promise);
    const { view, applyHighlights, triggered } = makePdfView({
      addAnnotation,
      deleteAnnotation,
    });

    const aiAnn: PdfAnnotationDto = {
      ann_id: "ann_orig",
      paper_id: "PAPER_A",
      page: 2,
      rects: [[0.1, 0.2, 0.5, 0.25]],
      kind: "highlight",
      color: "purple",
      author: "agent",
      lens: "methods",
      grounding_tier: "exact_visual",
      exact_text: "key equation",
      comment: "AI note",
      intent: "general",
      style: {
        visual_rect: [0.5, 0.1, 0.9, 0.4],
        linked_anchors: [
          { page: 3, label: "Table 1", rects: [[0.1, 0.1, 0.2, 0.2]] },
        ],
      },
    } as PdfAnnotationDto;

    (view as any)._annotations = [aiAnn];
    (view as any)._pushUndo({
      type: "create",
      annId: "ann_orig",
      page: 2,
    });
    await (view as any)._deleteAnnotationWithUndo(aiAnn);
    expect((view as any)._annotations).toHaveLength(0);
    expect(triggered.length).toBeGreaterThanOrEqual(1);

    // Trigger two concurrent undo calls — second must be blocked by _undoInFlight
    const undo1 = (view as any)._undoLastAction();
    const undo2 = (view as any)._undoLastAction();
    expect(addAnnotation).toHaveBeenCalledTimes(1);

    addReq.resolve({
      ann_id: "ann_remapped",
      paper_id: "PAPER_A",
      page: 2,
      rects: [[0.1, 0.2, 0.5, 0.25]],
      kind: "highlight",
      color: "purple",
      author: "user", // simulates daemon resetting author on addAnnotation
      lens: "",
      grounding_tier: "manual",
      exact_text: "key equation",
      comment: "AI note",
      intent: "general",
    } as PdfAnnotationDto);
    await Promise.all([undo1, undo2]);

    const restored = (view as any)._annotations[0] as PdfAnnotationDto;
    expect(restored.ann_id).toBe("ann_remapped");
    expect(restored.author).toBe("agent");
    expect(restored.lens).toBe("methods");
    expect(restored.grounding_tier).toBe("exact_visual");
    expect(restored.style?.visual_rect).toEqual([0.5, 0.1, 0.9, 0.4]);
    expect(restored.style?.linked_anchors?.[0]?.label).toBe("Table 1");
    expect(applyHighlights).toHaveBeenCalled();

    // Earlier create entry MUST have been remapped to ann_remapped
    await (view as any)._undoLastAction();
    expect(deleteAnnotation).toHaveBeenLastCalledWith(
      "PAPER_A",
      "ann_remapped"
    );
  });

  it("GAP-ANNO-10: supports update & adopt undo entries and keeps failed undo entries on stack", async () => {
    const unadoptAnnotation = vi.fn(async (_k: string, id: string) => ({
      ann_id: id,
      paper_id: _k,
      page: 1,
      rects: [[0.1, 0.1, 0.3, 0.2]],
      kind: "highlight",
      color: "blue",
      author: "agent",
      lens: "critique",
      grounding_tier: "block_fuzzy",
      exact_text: "claim",
      comment: "orig",
      intent: "general",
    }));
    const updateAnnotation = vi
      .fn()
      .mockResolvedValueOnce({
        ann_id: "ann_u",
        paper_id: "PAPER_A",
        page: 1,
        rects: [[0.1, 0.1, 0.3, 0.2]],
        kind: "highlight",
        color: "pink",
        comment: "edited",
        intent: "general",
        exact_text: "q",
      })
      .mockRejectedValueOnce(new Error("temporary lock timeout"))
      .mockResolvedValueOnce({
        ann_id: "ann_u",
        paper_id: "PAPER_A",
        page: 1,
        rects: [[0.1, 0.1, 0.3, 0.2]],
        kind: "highlight",
        color: "yellow",
        comment: "before",
        intent: "general",
        exact_text: "q",
      });
    const { view, applyHighlights } = makePdfView({
      updateAnnotation,
      unadoptAnnotation,
    });
    const ann: PdfAnnotationDto = {
      ann_id: "ann_u",
      paper_id: "PAPER_A",
      page: 1,
      rects: [[0.1, 0.1, 0.3, 0.2]],
      kind: "highlight",
      color: "yellow",
      comment: "before",
      intent: "general",
      exact_text: "q",
    } as PdfAnnotationDto;
    (view as any)._annotations = [ann];

    // Edit via popover -> pushes update undo entry and syncs Reconstruct
    const pageEl = document.createElement("div");
    (view as any).contentEl.appendChild(pageEl);
    view._openCreatePopover({
      anchorEl: pageEl,
      page: 1,
      rects: ann.rects,
      kind: "highlight",
      exactText: "q",
      existingAnn: ann,
    });
    const textarea = (view as any).contentEl.querySelector(
      '[data-pf-testid="pdf-popover-comment"]'
    ) as HTMLTextAreaElement;
    textarea.value = "edited";
    const saveBtn = (view as any).contentEl.querySelector(
      '[data-pf-testid="pdf-save-ann-btn"]'
    ) as HTMLButtonElement;
    saveBtn.click();
    await vi.waitFor(() => {
      expect((view as any)._annotations[0].comment).toBe("edited");
      expect(applyHighlights).toHaveBeenCalled();
    });

    // Undo fails once -> entry MUST remain on stack
    await (view as any)._undoLastAction();
    expect((view as any)._undoStack).toHaveLength(1);
    // Retry succeeds -> reverts comment to "before"
    await (view as any)._undoLastAction();
    expect((view as any)._annotations[0].comment).toBe("before");

    // Adopt undo calls unadoptAnnotation when present
    (view as any)._annotations = [{ ...ann, author: "user" }];
    (view as any)._pushUndo({
      type: "adopt",
      ann: { ...ann, author: "agent", lens: "critique" },
    });
    await (view as any)._undoLastAction();
    expect(unadoptAnnotation).toHaveBeenCalledWith("PAPER_A", "ann_u");
    expect((view as any)._annotations[0].author).toBe("agent");
  });

  it("GAP-ANNO-14a: scrubs raw grounding_tier strings from popover badge & tooltip", () => {
    const { view } = makePdfView();
    const pageEl = document.createElement("div");
    (view as any).contentEl.appendChild(pageEl);

    for (const [raw, expected] of [
      ["margin_fallback", "Margin note"],
      ["exact_visual", "Exact match"],
      ["exact", "Exact match"],
      ["block_fuzzy", "Section match"],
      ["manual", "Manual mark"],
    ] as const) {
      view._openCreatePopover({
        anchorEl: pageEl,
        page: 1,
        rects: [[0.1, 0.1, 0.3, 0.2]],
        kind: "highlight",
        exactText: "quote",
        existingAnn: {
          ann_id: `ann_${raw}`,
          paper_id: "PAPER_A",
          page: 1,
          rects: [[0.1, 0.1, 0.3, 0.2]],
          kind: "highlight",
          color: "yellow",
          author: "agent",
          lens: "methods",
          grounding_tier: raw,
          comment: "note",
          exact_text: "quote",
          intent: "general",
        } as PdfAnnotationDto,
      });
      const badge = (view as any).contentEl.querySelector(
        '[data-pf-testid="pdf-popover-grounding-badge"]'
      ) as HTMLElement;
      expect(badge.textContent).toBe(expected);
      expect(badge.textContent).not.toContain("_");
      expect(badge.getAttribute("title")).not.toContain("_");
    }
  });

  it("GAP-ANNO-15b: popover traps Tab and blocks close while saving; Margin Rail supports keyboard and unloads child Components", async () => {
    const saveReq = deferred<PdfAnnotationDto>();
    const { view } = makePdfView({
      updateAnnotation: vi.fn(() => saveReq.promise),
    });
    (view as any)._showMarginRail = true;
    const pageEl = document.createElement("div");
    pageEl.setAttribute("data-page", "1");
    (view as any).contentEl.appendChild(pageEl);

    const ann: PdfAnnotationDto = {
      ann_id: "ann_m1",
      paper_id: "PAPER_A",
      page: 1,
      rects: [[0.1, 0.1, 0.3, 0.2]],
      kind: "highlight",
      color: "yellow",
      comment: "Margin **note**",
      exact_text: "q",
      intent: "general",
    } as PdfAnnotationDto;

    // Spy on Component.prototype.unload to confirm per-page cleanup
    const unloadSpy = vi.spyOn(Component.prototype, "unload");
    (view as any)._renderMarginRail(pageEl, [ann]);
    const card = pageEl.querySelector(
      '[data-pf-testid="pdf-margin-card"]'
    ) as HTMLElement;
    expect(card.getAttribute("role")).toBe("button");
    expect(card.getAttribute("tabindex")).toBe("0");

    // Re-rendering page Margin Rail must unload previous child Component
    const prevUnloads = unloadSpy.mock.calls.length;
    (view as any)._renderMarginRail(pageEl, [ann]);
    expect(unloadSpy.mock.calls.length).toBeGreaterThan(prevUnloads);

    // Shift+Enter opens edit popover from Margin Rail card
    const card2 = pageEl.querySelector(
      '[data-pf-testid="pdf-margin-card"]'
    ) as HTMLElement;
    card2.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        shiftKey: true,
        bubbles: true,
      })
    );
    const pop = (view as any).contentEl.querySelector(
      '[data-pf-testid="pdf-create-popover"]'
    ) as HTMLElement;
    expect(pop).not.toBeNull();
    expect(pop.getAttribute("role")).toBe("dialog");

    // Escape is blocked while save mutation is in flight
    const saveBtn = pop.querySelector(
      '[data-pf-testid="pdf-save-ann-btn"]'
    ) as HTMLButtonElement;
    saveBtn.click();
    pop.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    );
    expect(pop.isConnected).toBe(true);

    saveReq.resolve({ ...ann, comment: "saved" });
    await vi.waitFor(() => {
      expect(
        (view as any).contentEl.querySelector(
          '[data-pf-testid="pdf-create-popover"]'
        )
      ).toBeNull();
    });

    // Teardown unloads remaining Margin Rail child Components
    const beforeTeardown = unloadSpy.mock.calls.length;
    (view as any)._teardownDocument();
    expect(unloadSpy.mock.calls.length).toBeGreaterThan(beforeTeardown);
  });
});

describe("Wave 2 — research-record.ts closed-loop fixes (GAP-ANNO-12)", () => {
  it("omits physical_page when blank, never sends 0, and switches to explicit Close with focus after save", async () => {
    const saveReadingRecord = vi.fn(async () => ({
      id: "REC_1",
      provenance: { status: "verified", basis: "recorded" },
    }));
    const onSaved = vi.fn();
    const modal = new ResearchRecordCaptureModal(
      {} as never,
      { saveReadingRecord } as never,
      "PAPER_1",
      "papers/PAPER_1.pdf",
      onSaved,
      { excerpt: "A quote", usage: "Background" }
    );
    document.body.appendChild(modal.contentEl);
    modal.onOpen();

    const pageInput = modal.contentEl.querySelector(
      'input[name="page"]'
    ) as HTMLInputElement;
    expect(pageInput.value).toBe("");
    const form = modal.contentEl.querySelector("form") as HTMLFormElement;
    form.dispatchEvent(new Event("submit", { cancelable: true }));

    await vi.waitFor(() => {
      expect(saveReadingRecord).toHaveBeenCalledTimes(1);
    });
    const sourceArg = saveReadingRecord.mock.calls[0][2] as Record<
      string,
      unknown
    >;
    expect(sourceArg.physical_page).toBeUndefined();
    expect("physical_page" in sourceArg).toBe(false);

    const buttons = Array.from(
      modal.contentEl.querySelectorAll("button")
    ) as HTMLButtonElement[];
    expect(buttons[0].textContent).toBe("Close");
    expect(document.activeElement).toBe(buttons[0]);
    expect(onSaved).toHaveBeenCalledTimes(1);
    modal.onClose();
  });

  it("keeps focus inside ResearchRecordModal on the newly appended correction item", async () => {
    const correctReadingRecord = vi.fn(async () => ({ jsonl_id: "CORR_1" }));
    const modal = new ResearchRecordModal(
      {} as never,
      { correctReadingRecord } as never,
      {
        id: "REC_1",
        paper_id: "PAPER_1",
        excerpt: "Quote",
        usage: "Methods",
        record_status: "active",
        provenance: { status: "verified", basis: "recorded" },
        corrections: [],
      } as never,
      vi.fn(),
      vi.fn()
    );
    document.body.appendChild(modal.contentEl);
    modal.onOpen();

    const corrInput = modal.contentEl.querySelector(
      'textarea[name="correction"]'
    ) as HTMLTextAreaElement;
    corrInput.value = "Updated wording";
    const reasonInput = modal.contentEl.querySelector(
      'input[name="reason"]'
    ) as HTMLInputElement;
    reasonInput.value = "Typo fix";
    const form = modal.contentEl.querySelector("form") as HTMLFormElement;
    form.dispatchEvent(new Event("submit", { cancelable: true }));

    await vi.waitFor(() => {
      const items = modal.contentEl.querySelectorAll(
        ".pf-record-correction-item"
      );
      expect(items).toHaveLength(1);
      expect(document.activeElement).toBe(items[0]);
      expect(modal.contentEl.contains(document.activeElement)).toBe(true);
    });
    modal.onClose();
  });
});

describe("Wave 2 — version-restore-modal.ts closed-loop fixes (GAP-ANNO-13b, 15a/b)", () => {
  it("uses async fs.promises.readFile with loading state & stale guard, handles invalid dates, respects isRestored, registers LayerStack modal priority 50, and unloads mdComponent on re-render", async () => {
    const readV1 = deferred<string>();
    const readV2 = deferred<string>();
    const vrSource = fs.readFileSync(
      path.resolve(__dirname, "../src/views/version-restore-modal.ts"),
      "utf-8"
    );
    expect(vrSource).not.toMatch(/\breadFileSync\s*\(/);
    expect(vrSource).toMatch(/fs\.promises\.readFile/);
    const readAsyncSpy = vi
      .spyOn(fs.promises, "readFile")
      .mockImplementation((fp: any) =>
        String(fp).includes("v1") ? readV1.promise : readV2.promise
      );
    const mdRenderSpy = vi
      .spyOn(MarkdownRenderer, "render")
      .mockImplementation(async (_app, markdown, el) => {
        el.textContent = markdown;
      });
    const unloadSpy = vi.spyOn(Component.prototype, "unload");
    const layerStack = new LayerStack();
    const resetLive = vi.fn();

    const modal = new VersionRestoreModal(
      {} as never,
      "PAPER_V",
      [
        {
          label: "v2",
          created_at: "not-a-real-date",
          source: "ocr",
          fulltext_size: 512,
          source_path: "/fake/v2.md",
        },
        {
          label: "v1",
          created_at: "",
          source: "ocr",
          fulltext_size: 256,
          source_path: "/fake/v1.md",
        },
      ],
      "v2",
      "/fake/current.md",
      vi.fn(),
      undefined,
      resetLive,
      undefined,
      { isRestored: false, layerStack }
    );
    document.body.appendChild(modal.contentEl);
    modal.onOpen();

    // Uses async fs.promises.readFile on the UI thread
    expect(readAsyncSpy).toHaveBeenCalled();

    // Registered in LayerStack with LAYER_PRIORITY.modal (50)
    expect(layerStack.topId()).toBe("modal:version-restore");
    expect((layerStack as any)._entries[0].priority).toBe(LAYER_PRIORITY.modal);

    // Invalid/empty dates render "—" instead of "Invalid Date"
    expect(modal.contentEl.textContent).not.toContain("Invalid Date");
    expect(
      modal.contentEl.querySelectorAll(".pf-vr-entry-date")[0].textContent
    ).toBe("—");
    expect(
      modal.contentEl.querySelectorAll(".pf-vr-entry-date")[1].textContent
    ).toBe("—");

    // Reset Live is hidden when isRestored is explicitly false
    expect(
      modal.contentEl.querySelector('[data-pf-testid="version-reset-live"]')
    ).toBeNull();

    // Loading state visible before async read finishes
    expect(
      modal.contentEl.querySelector(
        '[data-pf-testid="version-preview-loading"]'
      )
    ).not.toBeNull();

    // Switch to v1 before v2 resolves -> unloads previous mdComponent
    const unloadsBeforeSwitch = unloadSpy.mock.calls.length;
    const entries =
      modal.contentEl.querySelectorAll<HTMLElement>(".pf-vr-entry");
    entries[1].click();
    expect(unloadSpy.mock.calls.length).toBeGreaterThan(unloadsBeforeSwitch);

    // Stale v2 resolves AFTER switching to v1 -> must not clobber v1
    readV1.resolve("V1 CONTENT");
    readV2.resolve("V2 STALE CONTENT");
    await vi.waitFor(() => {
      const content = modal.contentEl.querySelector(".pf-vr-content");
      expect(content?.textContent).toContain("V1 CONTENT");
      expect(content?.textContent).not.toContain("V2 STALE CONTENT");
    });
    expect(mdRenderSpy).toHaveBeenCalledWith(
      expect.anything(),
      "V1 CONTENT",
      expect.anything(),
      "/fake/v1.md",
      expect.anything()
    );
    expect(
      mdRenderSpy.mock.calls.some((call) => call[1] === "V2 STALE CONTENT")
    ).toBe(false);

    // Opening inline confirm focuses cancel button inside modal
    modal.contentEl
      .querySelector<HTMLButtonElement>('[data-pf-testid="version-restore"]')!
      .click();
    const cancelBtn = modal.contentEl.querySelector<HTMLButtonElement>(
      '[data-pf-testid="version-restore-cancel"]'
    )!;
    expect(document.activeElement).toBe(cancelBtn);

    // Closing unregisters from LayerStack and unloads mdComponent
    const unloadsBeforeClose = unloadSpy.mock.calls.length;
    modal.onClose();
    expect(layerStack.hasOpen()).toBe(false);
    expect(unloadSpy.mock.calls.length).toBeGreaterThan(unloadsBeforeClose);
  });
});
