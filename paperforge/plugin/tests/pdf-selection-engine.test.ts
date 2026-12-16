import { describe, it, expect } from "vitest";
import {
  buildPageTextModel,
  findTextMatchesInModel,
  formatMarkdownBlockquote,
  hitTestPoint,
  normalizeQuoteText,
  selectRange,
  selectWordAt,
  selectLineOrParagraphAt,
  type PdfTextContentLike,
  type PdfViewportLike,
} from "../src/views/pdf-selection-engine";

const BASE_VP: PdfViewportLike = {
  width: 600,
  height: 800,
  transform: [1, 0, 0, -1, 0, 800],
};

function makeItem(
  str: string,
  x: number,
  yTopDown: number,
  width: number,
  fontH = 12
) {
  // Convert top-down Y (0..800) to PDF bottom-up baseline Y for transform [1,0,0,-1,0,800]
  const baselinePdfY = 800 - yTopDown;
  return {
    str,
    transform: [1, 0, 0, fontH, x, baselinePdfY],
    width,
    height: fontH,
  };
}

describe("pdf-selection-engine (Option B geometric engine)", () => {
  it("detects two-column XY-cut layout with full-width title and sorts reading order without column jumping", () => {
    const tc: PdfTextContentLike = {
      items: [
        // Full-width title spanning across center gutter (x=60..540)
        makeItem("Deep Learning for Knee MRI Segmentation", 60, 60, 480, 18),
        // Interleaved PDF stream order: Left Col Line 1, Right Col Line 1, Left Col Line 2, Right Col Line 2
        makeItem("Left column first line", 50, 140, 200, 12),
        makeItem("Right column first line", 340, 140, 200, 12),
        makeItem("Left column second line", 50, 162, 200, 12),
        makeItem("Right column second line", 340, 162, 200, 12),
        makeItem("Left column third line", 50, 184, 200, 12),
        makeItem("Right column third line", 340, 184, 200, 12),
      ],
    };

    const model = buildPageTextModel(tc, BASE_VP);
    expect(model.lines).toHaveLength(7);

    // Title first, then all Left column lines, then all Right column lines
    const orderedText = model.runs.map((r) => r.str);
    expect(orderedText).toEqual([
      "Deep Learning for Knee MRI Segmentation",
      "Left column first line",
      "Left column second line",
      "Left column third line",
      "Right column first line",
      "Right column second line",
      "Right column third line",
    ]);

    // Dragging inside Left column even when cursor drifts into center gutter (nx=0.49) stays in Left column!
    const anchor = hitTestPoint(model, 55 / 600, 138 / 800)!;
    expect(anchor).not.toBeNull();
    const anchorCol = model.runs[anchor.runIndex].columnId;
    const focus = hitTestPoint(model, 295 / 600, 182 / 800, anchorCol)!;
    const sel = selectRange(model, anchor, focus);
    expect(sel.exactText).toContain("Left column first line");
    expect(sel.exactText).toContain("Left column third line");
    expect(sel.exactText).not.toContain("Right column");
    expect(sel.rects).toHaveLength(3);
  });

  it("handles full-width spanning figure caption between two-column sections via recursive XY-cut", () => {
    const tc: PdfTextContentLike = {
      items: [
        makeItem("Col1 top A", 50, 100, 180, 12),
        makeItem("Col2 top B", 350, 100, 180, 12),
        makeItem("Col1 top C", 50, 120, 180, 12),
        makeItem("Col2 top D", 350, 120, 180, 12),
        makeItem(
          "Figure 1. Full width spanning caption across both columns.",
          60,
          200,
          480,
          11
        ),
        makeItem("Col1 bot E", 50, 260, 180, 12),
        makeItem("Col2 bot F", 350, 260, 180, 12),
        makeItem("Col1 bot G", 50, 280, 180, 12),
        makeItem("Col2 bot H", 350, 280, 180, 12),
      ],
    };

    const model = buildPageTextModel(tc, BASE_VP);
    expect(model.runs.map((r) => r.str)).toEqual([
      "Col1 top A",
      "Col1 top C",
      "Col2 top B",
      "Col2 top D",
      "Figure 1. Full width spanning caption across both columns.",
      "Col1 bot E",
      "Col1 bot G",
      "Col2 bot F",
      "Col2 bot H",
    ]);
  });

  it("computes tight horizontal glyph bounds from item.width without overhang", () => {
    const tc: PdfTextContentLike = {
      items: [
        {
          str: "Precision",
          transform: [1, 0, 0, 12, 100, 700],
          width: 60, // exact 60px advance width at scale 1
          height: 12,
        },
      ],
    };
    const model = buildPageTextModel(tc, BASE_VP);
    expect(model.runs).toHaveLength(1);
    const run = model.runs[0];
    expect(run.l).toBeCloseTo(100 / 600, 5);
    expect(run.r).toBeCloseTo(160 / 600, 5);

    // Selecting full item yields exact normalized box matching item.width
    const sel = selectRange(
      model,
      { runIndex: 0, charOffset: 0 },
      { runIndex: 0, charOffset: "Precision".length }
    );
    expect(sel.exactText).toBe("Precision");
    expect(sel.rects[0][0]).toBeCloseTo(100 / 600, 5);
    expect(sel.rects[0][2]).toBeCloseTo(160 / 600, 5);

    // Sub-range selection inside item stays strictly inside [l, r]
    const sub = selectRange(
      model,
      { runIndex: 0, charOffset: 0 },
      { runIndex: 0, charOffset: 4 }
    );
    expect(sub.exactText).toBe("Prec");
    expect(sub.rects[0][2]).toBeLessThan(run.r);
    expect(sub.rects[0][2]).toBeGreaterThan(run.l);
  });

  it("supports double-click word selection and triple-click paragraph selection", () => {
    const tc: PdfTextContentLike = {
      items: [
        // Paragraph 1 (lines at y=100, 118)
        makeItem("Hello", 60, 100, 40, 12),
        makeItem("radiomics", 108, 100, 72, 12),
        makeItem("world.", 186, 100, 45, 12),
        makeItem("Second line of para one.", 60, 118, 180, 12),
        // Paragraph 2 after gap (y=170)
        makeItem("Separate second paragraph.", 60, 170, 190, 12),
      ],
    };

    const model = buildPageTextModel(tc, BASE_VP);

    // Double-click inside "radiomics"
    const wordSel = selectWordAt(model, 130 / 600, 96 / 800);
    expect(wordSel).not.toBeNull();
    expect(wordSel!.exactText).toBe("radiomics");
    expect(wordSel!.rects).toHaveLength(1);
    expect(wordSel!.rects[0][0]).toBeCloseTo(108 / 600, 4);
    expect(wordSel!.rects[0][2]).toBeCloseTo(180 / 600, 4);

    // Triple-click on line 1 selects Paragraph 1 (both lines collapsed into clean prose), stopping before Paragraph 2
    const paraSel = selectLineOrParagraphAt(model, 130 / 600, 96 / 800);
    expect(paraSel).not.toBeNull();
    expect(paraSel!.exactText).toBe(
      "Hello radiomics world. Second line of para one."
    );
    expect(paraSel!.rects).toHaveLength(2);
  });

  it("finds all on-page search match rects in reading order and formats clean Markdown blockquotes", () => {
    const tc: PdfTextContentLike = {
      items: [
        makeItem("Hazard ratio was 0.62 in the primary cohort.", 60, 100, 320, 12),
        makeItem("Adjusted hazard ratio remained significant.", 60, 120, 320, 12),
      ],
    };
    const model = buildPageTextModel(tc, BASE_VP);
    const matches = findTextMatchesInModel(model, "hazard ratio");
    expect(matches).toHaveLength(2);
    expect(matches[0].rects).toHaveLength(1);
    expect(matches[1].rects).toHaveLength(1);
    expect(matches[0].rects[0][1]).toBeLessThan(matches[1].rects[0][1]);

    // Multi-line quote normalization collapses intra-paragraph wraps & preserves paragraph breaks
    expect(
      normalizeQuoteText("Line one wraps\nonto line two\n\nSecond para\ncontinues.")
    ).toBe("Line one wraps onto line two\n\nSecond para continues.");
    const bq = formatMarkdownBlockquote(
      "Intra-paragraph wrap\nstays inside blockquote.",
      "[[Paper|P1 p.3]]"
    );
    expect(bq).toBe(
      '> "Intra-paragraph wrap stays inside blockquote." — [[Paper|P1 p.3]]'
    );
    expect(bq.split("\n").every((line) => line.startsWith(">"))).toBe(true);

    const multiParaBq = formatMarkdownBlockquote(
      "First para\nline two.\n\nSecond para\nline four.",
      "[[Paper|P1 p.3]]"
    );
    expect(multiParaBq.split("\n").every((line) => line.startsWith(">"))).toBe(
      true
    );
  });

  it("joins hyphenated line-wraps cleanly on selection copy and keeps single-column layouts intact", () => {
    const tc: PdfTextContentLike = {
      items: [
        makeItem("This   method uses a", 60, 100, 400, 12),
        makeItem("hyper-", 60, 120, 40, 12),
        makeItem("parameterized model.", 60, 140, 150, 12),
      ],
    };
    const model = buildPageTextModel(tc, BASE_VP);
    const sel = selectRange(
      model,
      { runIndex: 1, charOffset: 0 },
      { runIndex: 2, charOffset: "parameterized model.".length }
    );
    expect(sel.exactText).toBe("hyperparameterized model.");
    expect(model.runs.every((r) => r.columnId === 0)).toBe(true);
  });

  it("handles mixed full-width Abstract with fragmented italic/superscript runs crossing x=0.5 without merging 2-column body below", () => {
    // Reproduces Fitzsimmons et al. (J Orthop Res 2008) layout:
    // Top full-width Title + fragmented Abstract crossing page midline, followed by 2-column body + bottom footer
    const tc: PdfTextContentLike = {
      items: [
        makeItem("Title Across Entire Width", 60, 50, 480, 16),
        // Fragmented full-width Abstract line (italic/superscript pieces sit directly on x=300 midline)
        makeItem(
          "ABSTRACT: A potential treatment modality uses ",
          60,
          110,
          225,
          10
        ),
        makeItem("nitric oxide", 288, 110, 54, 10), // crosses x=300 center!
        makeItem("1", 343, 108, 6, 7),
        makeItem("signaling in human chondrocytes.", 352, 110, 188, 10),
        makeItem("Second line of abstract also wraps ", 60, 126, 228, 10),
        makeItem("calmodulin", 290, 126, 56, 10), // crosses x=300 center!
        makeItem("and cGMP pathways cleanly.", 349, 126, 191, 10),
        makeItem("Short ending line of abstract.", 60, 142, 160, 10),
        // Two-column body underneath (gutter gap between x=280 and x=320 = 40px)
        makeItem(
          "To provide patients with better pain relief,",
          60,
          210,
          220,
          11
        ),
        makeItem("studies and human clinical trials showed", 320, 210, 220, 11),
        makeItem("cartilage defects require new scaffolds.", 60, 228, 220, 11),
        makeItem(
          "consistent improvements in matrix synthesis.",
          320,
          228,
          220,
          11
        ),
        makeItem(
          "We evaluated pulsed electric fields today.",
          60,
          246,
          220,
          11
        ),
        makeItem(
          "These findings support our main hypothesis.",
          320,
          246,
          220,
          11
        ),
        // Isolated bottom running footer
        makeItem("854 JOURNAL OF ORTHOPAEDIC RESEARCH", 60, 770, 210, 8),
      ],
    };

    const model = buildPageTextModel(tc, BASE_VP);
    const ordered = model.runs.map((r) => r.str);
    const idxLeft3 = ordered.indexOf(
      "We evaluated pulsed electric fields today."
    );
    const idxRight1 = ordered.indexOf(
      "studies and human clinical trials showed"
    );
    expect(idxLeft3).toBeGreaterThan(-1);
    expect(idxRight1).toBeGreaterThan(idxLeft3);

    // Dragging inside Left column NEVER merges Right column runs on the same Y!
    const lAnchor = hitTestPoint(model, 60 / 600, 210 / 800)!;
    const lAnchorCol = model.runs[lAnchor.runIndex].columnId;
    const lFocus = hitTestPoint(model, 282 / 600, 246 / 800, lAnchorCol)!;
    const leftSel = selectRange(model, lAnchor, lFocus);
    expect(leftSel.exactText).toContain("To provide patients");
    expect(leftSel.exactText).toContain(
      "We evaluated pulsed electric fields today."
    );
    expect(leftSel.exactText).not.toContain("studies and human");
    expect(leftSel.exactText).not.toContain("consistent improvements");
    expect(leftSel.exactText).not.toContain("These findings");
    for (const r of leftSel.rects) {
      expect(r[2]).toBeLessThanOrEqual(290 / 600);
    }

    // Cross-column sweep from Left column into Right column skips bottom running footer!
    const rFocus = hitTestPoint(model, 420 / 600, 228 / 800, lAnchorCol)!;
    const crossSel = selectRange(model, lAnchor, rFocus);
    expect(crossSel.exactText).toContain(
      "We evaluated pulsed electric fields today."
    );
    expect(crossSel.exactText).toContain(
      "studies and human clinical trials showed"
    );
    expect(crossSel.exactText).not.toContain("854 JOURNAL");
  });

  it("preserves native PDF.js column-ordered stream on real Wiley/Fitzsimmons layout without scrambling", () => {
    const tc: PdfTextContentLike = {
      items: [
        makeItem(
          "A Pulsing Electric Field Increases Proliferation",
          36,
          40,
          500,
          16
        ),
        makeItem("Robert J. Fitzsimmons, Stephen L. Gordon", 36, 85, 380, 11),
        // 6-line fragmented Abstract crossing center x=300
        makeItem("ABSTRACT: A potential treatment ", 36, 168, 175, 10),
        makeItem("modality", 214, 168, 42, 10),
        makeItem(" for joint pain ", 258, 168, 72, 10),
        makeItem("in vivo", 332, 168, 36, 10),
        makeItem(".", 368, 168, 4, 10),
        makeItem("Nitric oxide ", 36, 182, 60, 10),
        makeItem("1", 97, 180, 5, 7),
        makeItem(
          " mediates downstream cGMP signaling in chondrocytes across ",
          104,
          182,
          260,
          10
        ),
        makeItem("time and amplitude.", 366, 182, 110, 10),
        makeItem(
          "LINE 3 abstract spanning midline cleanly across page width.",
          36,
          196,
          490,
          10
        ),
        makeItem(
          "LINE 4 abstract spanning midline cleanly across page width.",
          36,
          210,
          490,
          10
        ),
        makeItem(
          "LINE 5 abstract spanning midline cleanly across page width.",
          36,
          224,
          490,
          10
        ),
        makeItem(
          "Keywords: pulsing electric field; chondrocytes; nitric oxide.",
          36,
          244,
          300,
          10
        ),
        // Native stream emits ENTIRE Left Column top-to-bottom BEFORE Right Column
        makeItem(
          "To provide patients with more treatment options for pain",
          36,
          346,
          240,
          11
        ),
        makeItem(
          "Cartilage tissue has limited capacity for repair",
          36,
          415,
          240,
          11
        ),
        makeItem("It is well known that PEMF signals have a", 36, 656, 240, 11),
        makeItem(
          "significant effect on tissue growth and repair in animal",
          36,
          679,
          240,
          11
        ),
        // Native stream then jumps UP to top of Right Column
        makeItem("studies and human clinical trials showed", 296, 346, 240, 11),
        makeItem("NO appears early in biochemical cascades", 296, 473, 240, 11),
        makeItem("MATERIALS AND METHODS", 296, 565, 135, 11),
        makeItem(
          "Majority of reagents were purchased from Sigma",
          296,
          580,
          240,
          11
        ),
        // Running bottom footer
        makeItem(
          "854 JOURNAL OF ORTHOPAEDIC RESEARCH JUNE 2008",
          36,
          760,
          200,
          8
        ),
      ],
    };

    const model = buildPageTextModel(tc, BASE_VP);
    const ordered = model.runs.map((r) => r.str);
    const idxLeftBottom = ordered.indexOf(
      "significant effect on tissue growth and repair in animal"
    );
    const idxRightTop = ordered.indexOf(
      "studies and human clinical trials showed"
    );
    expect(idxLeftBottom).toBeGreaterThan(-1);
    expect(idxRightTop).toBeGreaterThan(idxLeftBottom);

    // Drag inside Left column must select ONLY Left column, never Right column
    const anchor = hitTestPoint(model, 36 / 600, 346 / 800)!;
    const anchorCol = model.runs[anchor.runIndex].columnId;
    const focusLeft = hitTestPoint(model, 280 / 600, 679 / 800, anchorCol)!;
    const leftSel = selectRange(model, anchor, focusLeft);
    expect(leftSel.exactText).toContain(
      "To provide patients with more treatment options"
    );
    expect(leftSel.exactText).toContain(
      "significant effect on tissue growth and repair in animal"
    );
    expect(leftSel.exactText).not.toContain("studies and human");
    expect(leftSel.exactText).not.toContain("MATERIALS AND METHODS");
    for (const r of leftSel.rects) {
      expect(r[2]).toBeLessThanOrEqual(290 / 600);
    }

    // Dragging directly across from Left column into Right column wraps naturally without footer
    const focusRight = hitTestPoint(model, 540 / 600, 473 / 800, anchorCol)!;
    const crossSel = selectRange(model, anchor, focusRight);
    expect(crossSel.exactText).toContain(
      "significant effect on tissue growth and repair in animal"
    );
    expect(crossSel.exactText).toContain(
      "NO appears early in biochemical cascades"
    );
    expect(crossSel.exactText).not.toContain("854 JOURNAL");
  });

  it("handles three-column layouts cleanly without bridging column gutters", () => {
    const tc: PdfTextContentLike = {
      items: [
        makeItem("ColA line 1", 40, 120, 130, 11),
        makeItem("ColB line 1", 230, 120, 130, 11),
        makeItem("ColC line 1", 420, 120, 130, 11),
        makeItem("ColA line 2", 40, 140, 130, 11),
        makeItem("ColB line 2", 230, 140, 130, 11),
        makeItem("ColC line 2", 420, 140, 130, 11),
      ],
    };
    const model = buildPageTextModel(tc, BASE_VP);
    expect(model.runs.map((r) => r.str)).toEqual([
      "ColA line 1",
      "ColA line 2",
      "ColB line 1",
      "ColB line 2",
      "ColC line 1",
      "ColC line 2",
    ]);
  });
});
