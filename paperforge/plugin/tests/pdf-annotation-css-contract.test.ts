import { describe, it, expect, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

vi.mock("obsidian", () => ({
  App: class {},
  Notice: class {},
  Menu: class {},
  Platform: { resourcePathPrefix: "app://local/" },
  TFile: class {},
  WorkspaceLeaf: class {},
  ItemView: class {
    leaf: unknown;
    app: unknown = {};
    contentEl: HTMLElement;
    constructor(leaf: unknown) {
      this.leaf = leaf;
      this.contentEl = document.createElement("div");
    }
    async setState() {}
  },
  Modal: class {
    app: unknown;
    contentEl: HTMLElement;
    constructor() {
      this.contentEl = document.createElement("div");
    }
    open() {}
    close() {}
  },
  Component: class {},
  MarkdownRenderer: class {},
  loadPdfJs: () => Promise.resolve(null),
}));

import {
  PDF_ANNOTATION_ALL_COLORS,
  PDF_ANNOTATION_HIGHLIGHT_COLORS,
  PDF_ANNOTATION_BOX_KINDS,
  PDF_ANNOTATION_COLOR_CLASSES,
  PDF_ANNOTATION_KIND_CLASSES,
  PDF_ANNOTATION_BOX_CLASS,
  PDF_ANNOTATION_AGENT_CLASS,
  PDF_ANNOTATION_MARGIN_BRACKET_CLASS,
  buildPdfAnnotationBoxClasses,
  pdfAnnotationColorClass,
} from "../src/views/pdf-annotator";

// Retention contract (PDF-005/PDF-006/PDF-007, A11Y-009): box classes are
// built at runtime, so a dead-CSS purge sees no usage. If a live rule below
// is deleted from styles.css this suite must fail.
const css = fs.readFileSync(path.resolve(__dirname, "../styles.css"), "utf-8");

function ruleBody(selector: string): string {
  const at = css.indexOf(selector + " {");
  expect(at, "missing CSS selector: " + selector).toBeGreaterThanOrEqual(0);
  const open = css.indexOf("{", at);
  const close = css.indexOf("}", open);
  return css.slice(open, close);
}
function ruleBodyContaining(selector: string, needle: string): string {
  let from = 0;
  for (;;) {
    const at = css.indexOf(selector + " {", from);
    expect(at, "missing CSS selector: " + selector).toBeGreaterThanOrEqual(0);
    const open = css.indexOf("{", at);
    const close = css.indexOf("}", open);
    const body = css.slice(open, close);
    if (body.includes(needle)) return body;
    from = close;
  }
}

describe("pdf annotation dynamic CSS registry", () => {
  it("registers every AnnotationColor and every box-rendered kind", () => {
    expect([...PDF_ANNOTATION_ALL_COLORS]).toEqual([
      "yellow",
      "green",
      "blue",
      "pink",
      "red",
      "purple",
      "ink",
      "gray",
      "transparent",
    ]);
    expect([...PDF_ANNOTATION_HIGHLIGHT_COLORS]).toEqual([
      "yellow",
      "green",
      "blue",
      "pink",
      "red",
      "purple",
    ]);
    expect([...PDF_ANNOTATION_BOX_KINDS]).toEqual([
      "highlight",
      "underline",
      "strikethrough",
      "area",
      "note",
      "textbox",
      "margin",
    ]);
    expect(Object.keys(PDF_ANNOTATION_COLOR_CLASSES).sort()).toEqual(
      [...PDF_ANNOTATION_ALL_COLORS].sort()
    );
    expect(Object.keys(PDF_ANNOTATION_KIND_CLASSES).sort()).toEqual(
      [...PDF_ANNOTATION_BOX_KINDS].sort()
    );
  });

  it("builds base classes and defaults missing/unknown color to yellow", () => {
    expect(
      buildPdfAnnotationBoxClasses({
        color: "yellow",
        kind: "highlight",
        author: "user",
      })
    ).toEqual([
      "pf-pdf-ann-box",
      "pf-pdf-ann--yellow",
      "pf-pdf-ann-kind--highlight",
    ]);
    expect(
      buildPdfAnnotationBoxClasses({ kind: "underline", author: "user" })[1]
    ).toBe("pf-pdf-ann--yellow");
    expect(pdfAnnotationColorClass("no-such-color")).toBe("pf-pdf-ann--yellow");
    expect(PDF_ANNOTATION_BOX_CLASS).toBe("pf-pdf-ann-box");
  });

  it("adds agent and margin-bracket flag classes", () => {
    expect(
      buildPdfAnnotationBoxClasses({
        color: "blue",
        kind: "highlight",
        author: "agent",
      })
    ).toEqual([
      "pf-pdf-ann-box",
      "pf-pdf-ann--blue",
      "pf-pdf-ann-kind--highlight",
      "pf-pdf-hl-agent",
    ]);
    expect(
      buildPdfAnnotationBoxClasses({
        color: "red",
        kind: "margin",
        author: "agent",
      })
    ).toEqual([
      "pf-pdf-ann-box",
      "pf-pdf-ann--red",
      "pf-pdf-ann-kind--margin",
      "pf-pdf-hl-agent",
      "pf-pdf-margin-bracket",
    ]);
    expect(
      buildPdfAnnotationBoxClasses({
        color: "red",
        kind: "margin",
        author: "user",
      })
    ).not.toContain("pf-pdf-hl-agent");
    expect(PDF_ANNOTATION_AGENT_CLASS).toBe("pf-pdf-hl-agent");
    expect(PDF_ANNOTATION_MARGIN_BRACKET_CLASS).toBe("pf-pdf-margin-bracket");
  });
});

describe("pdf annotation CSS rules exist for every dynamic combination", () => {
  it("has base and hover rules for all 6 highlight colors", () => {
    for (const c of PDF_ANNOTATION_HIGHLIGHT_COLORS) {
      ruleBody(`.pf-pdf-ann-box.pf-pdf-ann--${c}`);
      ruleBody(`.pf-pdf-ann-box.pf-pdf-ann--${c}.is-ann-hover`);
    }
  });

  it("has underline rules per highlight color", () => {
    expect(ruleBody(".pf-pdf-ann-box.pf-pdf-ann-kind--underline")).toContain(
      "background: transparent"
    );
    for (const c of PDF_ANNOTATION_HIGHLIGHT_COLORS) {
      expect(
        ruleBody(`.pf-pdf-ann-box.pf-pdf-ann-kind--underline.pf-pdf-ann--${c}`)
      ).toContain("border-bottom-color:");
    }
  });

  it("has strikethrough, area, textbox, note and margin-bracket rules", () => {
    const strike = ruleBody(".pf-pdf-ann-box.pf-pdf-ann-kind--strikethrough");
    expect(strike).toContain("background: transparent");
    expect(strike).toContain("linear-gradient");
    expect(strike).toContain("currentColor");
    expect(
      ruleBodyContaining(".pf-pdf-ann-box.pf-pdf-ann-kind--area", "dashed")
    ).toContain("dashed");
    expect(ruleBody(".pf-pdf-ann-box.pf-pdf-ann-kind--textbox")).toContain(
      "pre-wrap"
    );
    expect(
      ruleBody(
        ".pf-pdf-ann-box.pf-pdf-ann-kind--note.pf-pdf-ann-kind--note.pf-pdf-ann-kind--note"
      )
    ).toContain("background: #fde047");
    // textbox/note/area opt out of multiply blending (grouped selector).
    expect(css).toContain(".pf-pdf-ann-box.pf-pdf-ann-kind--textbox,");
    expect(css).toContain(".pf-pdf-ann-box.pf-pdf-ann-kind--note,");
    expect(css).toContain(".pf-pdf-ann-box.pf-pdf-ann-kind--area {");
    expect(ruleBody(".pf-pdf-ann-box.pf-pdf-margin-bracket")).toContain(
      "border-left:"
    );
    expect(
      ruleBody('.pf-pdf-ann-box.pf-pdf-margin-bracket[data-ann-line-idx="0"]')
    ).toContain("box-shadow: none");
  });

  it("has agent rules: generic, per-color, first-line and hover", () => {
    expect(ruleBody(".pf-pdf-ann-box.pf-pdf-hl-agent")).toContain("dotted");
    expect(
      ruleBody('.pf-pdf-ann-box.pf-pdf-hl-agent[data-ann-line-idx="0"]')
    ).toContain("box-shadow:");
    expect(ruleBody(".pf-pdf-ann-box.pf-pdf-hl-agent.is-ann-hover")).toContain(
      "background:"
    );
    for (const c of PDF_ANNOTATION_HIGHLIGHT_COLORS) {
      ruleBody(`.pf-pdf-ann-box.pf-pdf-hl-agent.pf-pdf-ann--${c}`);
      ruleBody(
        `.pf-pdf-ann-box.pf-pdf-hl-agent.pf-pdf-ann--${c}[data-ann-line-idx="0"]`
      );
      ruleBody(`.pf-pdf-ann-box.pf-pdf-hl-agent.pf-pdf-ann--${c}.is-ann-hover`);
    }
  });

  it("has agent area variants generic and per highlight color", () => {
    expect(
      ruleBody(".pf-pdf-ann-box.pf-pdf-ann-kind--area.pf-pdf-hl-agent")
    ).toContain("dashed");
    for (const c of PDF_ANNOTATION_HIGHLIGHT_COLORS) {
      expect(
        ruleBody(
          `.pf-pdf-ann-box.pf-pdf-ann-kind--area.pf-pdf-hl-agent.pf-pdf-ann--${c}`
        )
      ).toContain("border-color:");
    }
  });

  it("keeps core declarations for representative rules", () => {
    expect(ruleBody(".pf-pdf-ann-box.pf-pdf-ann--yellow")).toContain(
      "rgba(255, 232, 117, 0.62)"
    );
    expect(ruleBody(".pf-pdf-ann-box.pf-pdf-ann-kind--underline")).toContain(
      "border-bottom: 2px solid"
    );
    expect(
      ruleBodyContaining(
        ".pf-pdf-ann-box.pf-pdf-ann-kind--area",
        "border: 1.5px dashed"
      )
    ).toContain("border: 1.5px dashed");
    const textbox = ruleBody(".pf-pdf-ann-box.pf-pdf-ann-kind--textbox");
    expect(textbox).toContain("background: rgba(255, 255, 255, 0.88)");
    expect(textbox).toContain("border: 1px solid");
    const agentYellow = ruleBody(
      ".pf-pdf-ann-box.pf-pdf-hl-agent.pf-pdf-ann--yellow"
    );
    expect(agentYellow).toContain("border-bottom-color:");
    expect(
      ruleBody(
        '.pf-pdf-ann-box.pf-pdf-hl-agent.pf-pdf-ann--yellow[data-ann-line-idx="0"]'
      )
    ).toContain("box-shadow: -3px 0 0 -0.5px");
    expect(ruleBody(".pf-pdf-ann-box")).toContain("position: absolute");
  });

  it("non-highlight colors fall back to the base box rule (no dedicated rule required)", () => {
    // ink/gray/transparent are registered colors produced by the helper, but
    // the palette never offers them for boxes; the base rule styles them.
    for (const c of ["ink", "gray", "transparent"]) {
      expect(pdfAnnotationColorClass(c)).toBe(`pf-pdf-ann--${c}`);
    }
    expect(ruleBody(".pf-pdf-ann-box")).toContain("mix-blend-mode: multiply");
  });
});
