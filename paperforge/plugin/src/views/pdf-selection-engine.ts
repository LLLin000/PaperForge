export interface PdfTextContentItem {
  str?: string;
  transform?: number[];
  width?: number;
  height?: number;
  hasEOL?: boolean;
  fontName?: string;
  dir?: string;
}

export interface PdfTextStyleMeta {
  fontFamily?: string;
  ascent?: number;
  descent?: number;
  vertical?: boolean;
}

export interface PdfTextContentLike {
  items?: PdfTextContentItem[];
  styles?: Record<string, PdfTextStyleMeta>;
}

export interface PdfViewportLike {
  width: number;
  height: number;
  transform?: number[];
}

export interface SimpleRectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface TextCharBox {
  char: string;
  /** Normalized [0..1] left, top, right, bottom */
  l: number;
  t: number;
  r: number;
  b: number;
}

export type SelectionFlowClass = "body" | "header_footer";

export interface TextRun {
  id: number;
  str: string;
  l: number;
  t: number;
  r: number;
  b: number;
  fontH: number;
  hasEOL: boolean;
  /** Cumulative normalized X edges inside this run, length === str.length + 1 */
  charEdges: number[];
  lineIndex: number;
  columnId: number;
  orderIndex: number;
  flowClass?: SelectionFlowClass;
}

export interface TextLine {
  lineIndex: number;
  columnId: number;
  l: number;
  t: number;
  r: number;
  b: number;
  runIndices: number[];
  flowClass?: SelectionFlowClass;
}

export interface PageTextModel {
  pageWidth: number;
  pageHeight: number;
  runs: TextRun[];
  lines: TextLine[];
  plainText: string;
}

export interface TextPosition {
  runIndex: number;
  charOffset: number;
}

export interface GeometricSelectionResult {
  rects: number[][];
  exactText: string;
  start: TextPosition;
  end: TextPosition;
}

/** 6-element 2D affine matrix multiply matching PDF.js `Util.transform(m1, m2)`. */
export function multiplyPdfTransform(m1: number[], m2: number[]): number[] {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

/**
 * Clean raw browser `Range.getClientRects()` against page bounds:
 * - Drops container-level / multi-paragraph jumbo boxes in two-column PDFs
 * - Merges only adjacent same-line fragments (refusing to bridge column gutters)
 * - Trims slight vertical overlap so adjacent highlight lines retain a subtle seam
 */
export function normalizeSelectionRects(
  rawRects: SimpleRectLike[],
  pageRect: { left: number; top: number; width: number; height: number }
): number[][] {
  if (pageRect.width <= 0 || pageRect.height <= 0) return [];
  interface PxBox {
    l: number;
    t: number;
    r: number;
    b: number;
    w: number;
    h: number;
  }
  const clipped: PxBox[] = [];
  for (const rc of rawRects) {
    if (rc.width < 2 || rc.height < 2) continue;
    const l = Math.max(0, rc.left - pageRect.left);
    const t = Math.max(0, rc.top - pageRect.top);
    const r = Math.min(pageRect.width, rc.right - pageRect.left);
    const b = Math.min(pageRect.height, rc.bottom - pageRect.top);
    const w = r - l;
    const h = b - t;
    if (w < 2 || h < 2) continue;
    clipped.push({ l, t, r, b, w, h });
  }
  if (clipped.length === 0) return [];

  const sortedHeights = clipped.map((x) => x.h).sort((a, b) => a - b);
  const medH = sortedHeights[Math.floor(sortedHeights.length / 2)] || 12;

  // Reject spurious container wrappers when normal line-height rects are present
  const nonGiant = clipped.filter(
    (x) =>
      x.h <= Math.max(medH * 2.6, 40) &&
      !(x.w > pageRect.width * 0.94 && x.h > pageRect.height * 0.12)
  );
  const pool = nonGiant.length > 0 ? nonGiant : clipped;

  // Drop boxes strictly contained inside another valid box
  const eps = 1.5;
  const deduped = pool.filter(
    (a, idx) =>
      !pool.some(
        (b, j) =>
          j !== idx &&
          b.l <= a.l + eps &&
          b.t <= a.t + eps &&
          b.r >= a.r - eps &&
          b.b >= a.b - eps &&
          b.w * b.h >= a.w * a.h
      )
  );

  // Sort top-to-bottom by line center, then left-to-right
  const band = Math.max(4, medH * 0.48);
  deduped.sort((a, b) => {
    const cyA = (a.t + a.b) / 2;
    const cyB = (b.t + b.b) / 2;
    if (Math.abs(cyA - cyB) > band) return cyA - cyB;
    return a.l - b.l;
  });

  // Merge contiguous glyphs/spans on the same line, never bridging column gutters
  const merged: PxBox[] = [];
  for (const cur of deduped) {
    const prev = merged[merged.length - 1];
    if (prev) {
      const prevCy = (prev.t + prev.b) / 2;
      const curCy = (cur.t + cur.b) / 2;
      const sameLine =
        Math.abs(prevCy - curCy) <= Math.min(prev.h, cur.h) * 0.48;
      const gutterLimit = Math.max(Math.min(prev.h, cur.h) * 1.8, 16);
      const smallGap = cur.l - prev.r <= gutterLimit && cur.l >= prev.l - eps;
      if (sameLine && smallGap) {
        prev.l = Math.min(prev.l, cur.l);
        prev.t = Math.min(prev.t, cur.t);
        prev.r = Math.max(prev.r, cur.r);
        prev.b = Math.max(prev.b, cur.b);
        prev.w = prev.r - prev.l;
        prev.h = prev.b - prev.t;
        continue;
      }
    }
    merged.push({ ...cur });
  }

  // Keep a crisp 1px breathing seam between stacked highlight lines
  for (let i = 1; i < merged.length; i++) {
    const dn = merged[i];
    for (let j = i - 1; j >= 0; j--) {
      const up = merged[j];
      if (dn.t - up.b >= medH) break;
      const horizOverlap = dn.l < up.r && dn.r > up.l;
      if (horizOverlap && up.b > dn.t - 0.5 && up.b - dn.t < medH) {
        const mid = (up.b + dn.t) / 2;
        up.b = Math.min(up.b, mid - 0.6);
        dn.t = Math.max(dn.t, mid + 0.6);
        if (dn.b - dn.t < 2) dn.b = dn.t + 2;
      }
    }
  }

  return merged.map((b) => [
    Math.max(0, Math.min(1, b.l / pageRect.width)),
    Math.max(0, Math.min(1, b.t / pageRect.height)),
    Math.max(0, Math.min(1, b.r / pageRect.width)),
    Math.max(0, Math.min(1, b.b / pageRect.height)),
  ]);
}

function charAdvanceWeight(ch: string): number {
  if (ch === " " || ch === "\t") return 0.28;
  if ("ilIjft.,:;!'|`".includes(ch)) return 0.29;
  if ("mwMW@#%&".includes(ch)) return 0.82;
  if ("ABCDEFGHIJKLMNOPQRSTUVWXYZ".includes(ch)) return 0.66;
  const code = ch.charCodeAt(0);
  // CJK / full-width glyphs
  if (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3000 && code <= 0x30ff) ||
    (code >= 0xff00 && code <= 0xffef)
  ) {
    return 0.96;
  }
  return 0.52;
}

function buildCharEdges(
  str: string,
  leftNorm: number,
  widthNorm: number
): number[] {
  const n = str.length;
  const edges = new Array<number>(n + 1);
  edges[0] = leftNorm;
  if (n === 0 || widthNorm <= 0) {
    for (let i = 1; i <= n; i++) edges[i] = leftNorm;
    return edges;
  }
  let totalWeight = 0;
  const weights = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const w = charAdvanceWeight(str[i]);
    weights[i] = w;
    totalWeight += w;
  }
  if (totalWeight <= 0) totalWeight = n;
  let acc = 0;
  for (let i = 0; i < n; i++) {
    acc += weights[i];
    edges[i + 1] = leftNorm + (acc / totalWeight) * widthNorm;
  }
  edges[n] = leftNorm + widthNorm;
  return edges;
}

function estimateStringWidthPx(str: string, fontHPx: number): number {
  let sum = 0;
  for (let i = 0; i < str.length; i++) {
    sum += charAdvanceWeight(str[i]);
  }
  return Math.max(fontHPx * 0.3, sum * fontHPx);
}

interface RawRun {
  str: string;
  l: number;
  t: number;
  r: number;
  b: number;
  fontH: number;
  hasEOL: boolean;
  isRotated?: boolean;
}

interface StreamLine {
  l: number;
  t: number;
  r: number;
  b: number;
  cy: number;
  medH: number;
  runs: RawRun[];
  flowClass: SelectionFlowClass;
  isRotated?: boolean;
}

interface ColumnBucket {
  minL: number;
  maxR: number;
  lines: StreamLine[];
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function median(vals: number[], fallback: number): number {
  if (vals.length === 0) return fallback;
  const sorted = [...vals].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] || fallback;
}

/** Zotero `rectsDist` Euclidean distance from point (nx, ny) to normalized box [l, t, r, b]. */
function pointRectDist(
  nx: number,
  ny: number,
  l: number,
  t: number,
  r: number,
  b: number
): number {
  const dx = nx < l ? l - nx : nx > r ? nx - r : 0;
  const dy = ny < t ? t - ny : ny > b ? ny - b : 0;
  return Math.hypot(dx, dy);
}

/**
 * Stage B: Coalesce consecutive runs in PDF.js native stream order into visual lines
 * WITHOUT global Y-sorting, refusing to merge across column gutters or backward X jumps.
 */
function groupStreamLines(
  rawRuns: RawRun[],
  pageWidth: number,
  pageHeight: number
): StreamLine[] {
  if (rawRuns.length === 0) return [];
  const aspect = Math.max(0.25, pageHeight / Math.max(1, pageWidth));
  const rawLines: Array<{
    runs: RawRun[];
    refCy: number;
    refH: number;
    l: number;
    t: number;
    r: number;
    b: number;
    medH: number;
    isRotated: boolean;
  }> = [];

  for (const r of rawRuns) {
    const rH = r.b - r.t;
    const rCy = (r.t + r.b) / 2;
    const rRot = Boolean(r.isRotated);
    const cur = rawLines[rawLines.length - 1];
    if (cur && cur.isRotated === rRot && !rRot) {
      const maxH = Math.max(cur.refH, rH);
      const yTol = Math.max(0.004, maxH * 0.55);
      const refFontX = cur.refH * aspect;
      const curFontX = r.fontH * aspect;
      const gutterJumpLimit = Math.max(
        0.022,
        Math.max(cur.refH, Math.min(refFontX, curFontX)) * 1.9
      );
      const backwardLimit = Math.max(0.015, cur.refH * 1.5);
      const sameBaseline = Math.abs(rCy - cur.refCy) <= yTol;
      const contiguousX =
        r.l <= cur.r + gutterJumpLimit && r.l >= cur.l - backwardLimit;
      if (sameBaseline && contiguousX) {
        cur.runs.push(r);
        cur.l = Math.min(cur.l, r.l);
        cur.t = Math.min(cur.t, r.t);
        cur.r = Math.max(cur.r, r.r);
        cur.b = Math.max(cur.b, r.b);
        if (rH >= cur.refH * 0.9) {
          cur.refCy = rCy;
          cur.refH = rH;
        }
        cur.medH = Math.max(cur.medH, rH);
        continue;
      }
    }
    rawLines.push({
      runs: [r],
      refCy: rCy,
      refH: rH,
      l: r.l,
      t: r.t,
      r: r.r,
      b: r.b,
      medH: rH,
      isRotated: rRot,
    });
  }

  const lines: StreamLine[] = rawLines.map((rl) => {
    rl.runs.sort((a, b) => a.l - b.l);
    const medH = median(
      rl.runs.map((x) => x.b - x.t),
      rl.medH || 0.015
    );
    const isEdgeStrip = rl.r <= 0.065 || rl.l >= 0.935;
    return {
      l: rl.l,
      t: rl.t,
      r: rl.r,
      b: rl.b,
      cy: (rl.t + rl.b) / 2,
      medH,
      runs: rl.runs,
      flowClass: rl.isRotated || isEdgeStrip ? "header_footer" : "body",
      isRotated: rl.isRotated,
    };
  });

  // Tag isolated top/bottom running headers & page numbers (`selection-flow.mjs` principle)
  for (let i = 0; i < lines.length; i++) {
    const f = lines[i];
    if (f.flowClass === "header_footer") continue;
    const nearMargin = f.b <= 0.085 || f.t >= 0.92;
    if (!nearMargin || f.b - f.t > 0.04) continue;
    const hasCloseBodyNeighbor = lines.some(
      (other, j) =>
        j !== i &&
        other.flowClass !== "header_footer" &&
        !(other.b <= 0.085 || other.t >= 0.92) &&
        ((f.b <= 0.085 && other.t - f.b <= f.medH * 1.2) ||
          (f.t >= 0.92 && f.t - other.b <= f.medH * 1.2))
    );
    if (!hasCloseBodyNeighbor) {
      f.flowClass = "header_footer";
    }
  }

  return lines;
}

function isStreamSpatiallyScrambled(streamLines: StreamLine[]): boolean {
  let backJumps = 0;
  let prev: StreamLine | null = null;
  for (const ln of streamLines) {
    if (ln.flowClass === "header_footer") continue;
    if (prev) {
      const sameCorridor =
        Math.min(ln.r, prev.r) - Math.max(ln.l, prev.l) > 0.04;
      if (sameCorridor && ln.t < prev.t - 0.12) {
        backJumps++;
        if (backJumps >= 2) return true;
      }
    }
    prev = ln;
  }
  return false;
}

function sortLinesSpatially(streamLines: StreamLine[]): StreamLine[][] {
  const cmpY = (a: StreamLine, b: StreamLine) =>
    Math.abs(a.t - b.t) <= Math.min(a.medH, b.medH) * 0.4
      ? a.l - b.l
      : a.t - b.t;
  const body = streamLines.filter((l) => l.flowClass !== "header_footer");
  const hf = streamLines
    .filter((l) => l.flowClass === "header_footer")
    .sort(cmpY);

  let nLeft = 0;
  let nRight = 0;
  for (const l of body) {
    if (l.r <= 0.52 && l.r - l.l < 0.48) nLeft++;
    else if (l.l >= 0.48 && l.r - l.l < 0.48) nRight++;
  }
  const twoCol = nLeft >= 3 && nRight >= 3;
  const groups: StreamLine[][] = [];
  if (!twoCol) {
    if (body.length > 0) groups.push([...body].sort(cmpY));
  } else {
    const sorted = [...body].sort(cmpY);
    let bandL: StreamLine[] = [];
    let bandR: StreamLine[] = [];
    let fullBand: StreamLine[] = [];
    const flushCols = () => {
      if (bandL.length > 0) {
        groups.push(bandL.sort(cmpY));
        bandL = [];
      }
      if (bandR.length > 0) {
        groups.push(bandR.sort(cmpY));
        bandR = [];
      }
    };
    const flushFull = () => {
      if (fullBand.length > 0) {
        groups.push(fullBand.sort(cmpY));
        fullBand = [];
      }
    };
    for (const ln of sorted) {
      if (ln.l < 0.4 && ln.r > 0.6) {
        flushCols();
        fullBand.push(ln);
      } else {
        flushFull();
        if ((ln.l + ln.r) * 0.5 < 0.5) bandL.push(ln);
        else bandR.push(ln);
      }
    }
    flushFull();
    flushCols();
  }
  if (hf.length > 0) groups.push(hf);
  return groups;
}

/**
 * Stage C + D: Stream-first + surgical de-interleave.
 * - Keeps native PDF.js stream order untouched when lines already arrive column-by-column
 *   (e.g. Title -> Abstract -> Left Col -> Right Col -> Footer).
 * - Only de-interleaves contiguous same-baseline rows where the stream explicitly emits
 *   multiple side-by-side columns on the same Y before moving down.
 */
function orderStreamLinesSurgically(streamLines: StreamLine[]): StreamLine[][] {
  if (streamLines.length === 0) return [];

  interface StreamRow {
    lines: StreamLine[];
    t: number;
    b: number;
    cy: number;
    medH: number;
  }

  const rows: StreamRow[] = [];
  for (const line of streamLines) {
    const prevRow = rows[rows.length - 1];
    if (prevRow) {
      const lastInRow = prevRow.lines[prevRow.lines.length - 1];
      const maxH = Math.max(prevRow.medH, line.medH);
      const minH = Math.min(prevRow.medH, line.medH);
      const sameRowY =
        Math.abs(line.cy - prevRow.cy) <= Math.max(0.005, maxH * 0.65);
      const gap = line.l - lastInRow.r;
      const distinctRightColumn = gap > Math.max(0.014, minH * 1.1);
      if (sameRowY && distinctRightColumn) {
        prevRow.lines.push(line);
        prevRow.t = Math.min(prevRow.t, line.t);
        prevRow.b = Math.max(prevRow.b, line.b);
        prevRow.cy = (prevRow.t + prevRow.b) / 2;
        prevRow.medH = Math.max(prevRow.medH, line.medH);
        continue;
      }
    }
    rows.push({
      lines: [line],
      t: line.t,
      b: line.b,
      cy: line.cy,
      medH: line.medH,
    });
  }

  const columnGroups: StreamLine[][] = [];
  let currentNativeGroup: StreamLine[] = [];

  const flushNativeGroup = () => {
    if (currentNativeGroup.length > 0) {
      columnGroups.push(currentNativeGroup);
      currentNativeGroup = [];
    }
  };

  let idx = 0;
  while (idx < rows.length) {
    const row = rows[idx];
    if (row.lines.length <= 1) {
      const line = row.lines[0];
      const prev = currentNativeGroup[currentNativeGroup.length - 1];
      if (prev) {
        const upJumpThreshold = Math.max(prev.medH, line.medH) * 2.0;
        const jumpedUpToNextColumn =
          line.t < prev.t - upJumpThreshold &&
          (line.l > prev.r - 0.02 || line.r < prev.l + 0.02);
        if (jumpedUpToNextColumn) {
          flushNativeGroup();
        }
      }
      currentNativeGroup.push(line);
      idx++;
      continue;
    }

    // Multi-column interleaved band detected on this same-Y row:
    flushNativeGroup();
    const buckets: ColumnBucket[] = row.lines.map((l) => ({
      minL: l.l,
      maxR: l.r,
      lines: [l],
    }));
    let bandPrevRow = row;
    let bandMedH = row.medH;
    idx++;

    while (idx < rows.length) {
      const nextRow = rows[idx];
      if (nextRow.lines.length > buckets.length) break;
      const maxH = Math.max(bandMedH, nextRow.medH);
      // Close band if Y jumps upward or across a huge vertical gap (e.g. distant footer)
      if (nextRow.t < bandPrevRow.t - maxH * 0.5) break;
      if (
        nextRow.lines.length === 1 &&
        nextRow.t - bandPrevRow.b > maxH * 2.5
      ) {
        break;
      }

      // Match each line in nextRow cleanly to a distinct bucket without crossing gutters
      const minGutterGap = Math.max(0.012, maxH * 0.8);
      const assignments: number[] = [];
      let valid = true;
      let minBucketAllowed = 0;

      for (const ln of nextRow.lines) {
        const centerX = (ln.l + ln.r) / 2;
        let chosen = -1;
        for (let bIdx = minBucketAllowed; bIdx < buckets.length; bIdx++) {
          const leftBound =
            bIdx === 0 ? -1 : (buckets[bIdx - 1].maxR + buckets[bIdx].minL) / 2;
          const rightBound =
            bIdx === buckets.length - 1
              ? 2
              : (buckets[bIdx].maxR + buckets[bIdx + 1].minL) / 2;
          // Reject lines spanning across either adjacent column gutter
          const crossesLeft = bIdx > 0 && ln.l < leftBound - 0.002;
          const crossesRight =
            bIdx < buckets.length - 1 && ln.r > rightBound + 0.002;
          if (
            !crossesLeft &&
            !crossesRight &&
            centerX >= leftBound &&
            centerX <= rightBound
          ) {
            // Also ensure bucket corridors remain well-separated after expansion
            const newMinL = Math.min(buckets[bIdx].minL, ln.l);
            const newMaxR = Math.max(buckets[bIdx].maxR, ln.r);
            const gapLeftOk =
              bIdx === 0 || newMinL - buckets[bIdx - 1].maxR >= minGutterGap;
            const gapRightOk =
              bIdx === buckets.length - 1 ||
              buckets[bIdx + 1].minL - newMaxR >= minGutterGap;
            if (gapLeftOk && gapRightOk) {
              chosen = bIdx;
              break;
            }
          }
        }
        if (chosen < 0) {
          valid = false;
          break;
        }
        assignments.push(chosen);
        minBucketAllowed = chosen + 1;
      }

      if (!valid) break;

      for (let k = 0; k < nextRow.lines.length; k++) {
        const b = buckets[assignments[k]];
        const ln = nextRow.lines[k];
        b.minL = Math.min(b.minL, ln.l);
        b.maxR = Math.max(b.maxR, ln.r);
        b.lines.push(ln);
      }
      bandPrevRow = nextRow;
      bandMedH = Math.max(bandMedH, nextRow.medH);
      idx++;
    }

    for (const bucket of buckets) {
      if (bucket.lines.length > 0) {
        columnGroups.push(bucket.lines);
      }
    }
  }

  flushNativeGroup();
  return columnGroups;
}

function joinRunsText(runs: TextRun[]): string {
  if (runs.length === 0) return "";
  let out = runs[0].str;
  for (let i = 1; i < runs.length; i++) {
    const prev = runs[i - 1];
    const cur = runs[i];
    const sameLine = prev.lineIndex === cur.lineIndex;
    if (!sameLine) {
      if (
        out.endsWith("-") &&
        !out.endsWith(" -") &&
        /^[a-zA-Z]/.test(cur.str)
      ) {
        out = out.slice(0, -1) + cur.str;
      } else {
        out += "\n" + cur.str;
      }
      continue;
    }
    const avgCharW = (prev.r - prev.l) / Math.max(1, prev.str.length) || 0.005;
    const gap = cur.l - prev.r;
    const needsSpace =
      gap > avgCharW * 0.22 && !out.endsWith(" ") && !cur.str.startsWith(" ");
    out += (needsSpace ? " " : "") + cur.str;
  }
  return out;
}

/**
 * Build a scale-invariant normalized `PageTextModel` from PDF.js `getTextContent()`.
 * All coordinates are stored in [0..1] normalized space relative to `viewport`.
 */
export function buildPageTextModel(
  textContent: PdfTextContentLike,
  viewport: PdfViewportLike,
  opts?: { spatialSort?: boolean }
): PageTextModel {
  const pageWidth = Math.max(1, viewport.width);
  const pageHeight = Math.max(1, viewport.height);
  const vt = viewport.transform;
  const styles = textContent.styles ?? {};
  const rawRuns: RawRun[] = [];

  for (const item of textContent.items ?? []) {
    const str = item.str ?? "";
    if (!str || !str.trim()) continue;
    const tx = item.transform;
    let xPx = 0;
    let baselineYPx = pageHeight * 0.5;
    let fontHPx = Math.max(
      6,
      (item.height || 10) * (vt ? Math.hypot(vt[0], vt[1]) || 1 : 1)
    );
    let vpScale = 1;

    if (tx && tx.length >= 6 && vt && vt.length >= 6) {
      vpScale = Math.hypot(vt[0], vt[1]) || 1;
      if (vt[3] < 0) {
        const m = multiplyPdfTransform(vt, tx);
        xPx = m[4];
        baselineYPx = m[5];
        fontHPx = Math.max(
          4,
          Math.hypot(m[2], m[3]) ||
            Math.hypot(m[0], m[1]) ||
            (item.height || 10) * vpScale
        );
      } else {
        const scaleY = Math.hypot(vt[2], vt[3]) || vpScale;
        xPx = vt[0] * tx[4] + vt[2] * tx[5] + vt[4];
        baselineYPx = pageHeight - (vt[1] * tx[4] + vt[3] * tx[5] + vt[5]);
        fontHPx = Math.max(4, Math.abs(tx[3] || item.height || 10) * scaleY);
      }
    } else if (tx && tx.length >= 6) {
      xPx = tx[4];
      baselineYPx = pageHeight - tx[5];
      fontHPx = Math.max(4, Math.abs(tx[3] || item.height || 10));
    }

    const styleMeta = item.fontName ? styles[item.fontName] : undefined;
    const ascent =
      typeof styleMeta?.ascent === "number" &&
      styleMeta.ascent > 0.3 &&
      styleMeta.ascent <= 1.2
        ? styleMeta.ascent
        : 0.84;
    const descentRaw =
      typeof styleMeta?.descent === "number"
        ? Math.abs(styleMeta.descent)
        : 0.18;
    const descent = descentRaw > 0.05 && descentRaw <= 0.45 ? descentRaw : 0.18;

    const itemWidthPx =
      typeof item.width === "number" && item.width > 0
        ? item.width * vpScale
        : estimateStringWidthPx(str, fontHPx);

    const topPx = Math.max(0, baselineYPx - fontHPx * ascent);
    const botPx = Math.min(pageHeight, baselineYPx + fontHPx * descent);
    const leftPx = Math.max(0, xPx);
    const rightPx = Math.min(pageWidth, xPx + Math.max(1, itemWidthPx));

    if (rightPx <= leftPx || botPx <= topPx) continue;

    const isRotated = Boolean(
      (tx && tx.length >= 4 && Math.abs(tx[1]) > Math.abs(tx[0]) * 1.5) ||
      item.dir === "ttb" ||
      styleMeta?.vertical
    );

    rawRuns.push({
      str,
      l: clamp01(leftPx / pageWidth),
      t: clamp01(topPx / pageHeight),
      r: clamp01(rightPx / pageWidth),
      b: clamp01(botPx / pageHeight),
      fontH: fontHPx / pageHeight,
      hasEOL: Boolean(item.hasEOL),
      ...(isRotated ? { isRotated: true } : {}),
    });
  }

  if (rawRuns.length === 0) {
    return { pageWidth, pageHeight, runs: [], lines: [], plainText: "" };
  }

  // Stage B-D: Preserve native PDF.js stream order unless translated/scrambled,
  // in which case spatially sort body columns & isolate header/footer/margins.
  const streamLines = groupStreamLines(rawRuns, pageWidth, pageHeight);
  const columnGroups =
    opts?.spatialSort || isStreamSpatiallyScrambled(streamLines)
      ? sortLinesSpatially(streamLines)
      : orderStreamLinesSurgically(streamLines);

  const runs: TextRun[] = [];
  const lines: TextLine[] = [];

  columnGroups.forEach((colFrags, colIdx) => {
    for (const frag of colFrags) {
      const rawLine = frag.runs;
      const lineIdx = lines.length;
      const runIndices: number[] = [];
      let lineL = 1;
      let lineT = 1;
      let lineR = 0;
      let lineB = 0;

      for (const r of rawLine) {
        const runIdx = runs.length;
        runIndices.push(runIdx);
        runs.push({
          id: runIdx,
          str: r.str,
          l: r.l,
          t: r.t,
          r: r.r,
          b: r.b,
          fontH: r.fontH,
          hasEOL: r.hasEOL,
          charEdges: buildCharEdges(r.str, r.l, r.r - r.l),
          lineIndex: lineIdx,
          columnId: colIdx,
          orderIndex: runIdx,
          flowClass: frag.flowClass,
        });
        lineL = Math.min(lineL, r.l);
        lineT = Math.min(lineT, r.t);
        lineR = Math.max(lineR, r.r);
        lineB = Math.max(lineB, r.b);
      }

      lines.push({
        lineIndex: lineIdx,
        columnId: colIdx,
        l: lineL,
        t: lineT,
        r: lineR,
        b: lineB,
        runIndices,
        flowClass: frag.flowClass,
      });
    }
  });

  const plainText = joinRunsText(runs);
  return { pageWidth, pageHeight, runs, lines, plainText };
}

function charOffsetInRun(run: TextRun, nx: number): number {
  const edges = run.charEdges;
  const n = run.str.length;
  if (nx <= edges[0]) return 0;
  if (nx >= edges[n]) return n;
  for (let i = 0; i < n; i++) {
    const mid = (edges[i] + edges[i + 1]) / 2;
    if (nx < mid) return i;
  }
  return n;
}

/**
 * Hit-test normalized coordinates `(nx, ny)` against `PageTextModel`
 * using Zotero-style Euclidean rect distance plus a gentle gutter-jitter lock
 * in whitespace so cross-column drags directly over target text still cross naturally.
 */
export function hitTestPoint(
  model: PageTextModel,
  nx: number,
  ny: number,
  preferredColumnId?: number
): TextPosition | null {
  if (model.runs.length === 0 || model.lines.length === 0) return null;

  // 1. Direct run hit (allows dragging intentionally onto any target column)
  for (const run of model.runs) {
    const padY = Math.max(0.002, (run.b - run.t) * 0.15);
    if (
      nx >= run.l &&
      nx <= run.r &&
      ny >= run.t - padY &&
      ny <= run.b + padY
    ) {
      return {
        runIndex: run.orderIndex,
        charOffset: charOffsetInRun(run, nx),
      };
    }
  }

  // 2. Nearest line in whitespace/gutter via Zotero `rectsDist` + gentle same-column preference
  let bestLine: TextLine | null = null;
  let bestScore = Infinity;

  for (const line of model.lines) {
    const dist = pointRectDist(nx, ny, line.l, line.t, line.r, line.b);
    const colPenalty =
      preferredColumnId !== undefined && line.columnId !== preferredColumnId
        ? 0.08
        : 0;
    const score = dist + colPenalty;
    if (score < bestScore) {
      bestScore = score;
      bestLine = line;
    }
  }

  if (!bestLine || bestLine.runIndices.length === 0) return null;

  // Find closest run on bestLine
  let bestRun = model.runs[bestLine.runIndices[0]];
  let bestDx = Infinity;
  for (const rIdx of bestLine.runIndices) {
    const run = model.runs[rIdx];
    const dx = nx < run.l ? run.l - nx : nx > run.r ? nx - run.r : 0;
    if (dx < bestDx) {
      bestDx = dx;
      bestRun = run;
    }
  }

  return {
    runIndex: bestRun.orderIndex,
    charOffset: charOffsetInRun(bestRun, nx),
  };
}

function compareTextPos(a: TextPosition, b: TextPosition): number {
  if (a.runIndex !== b.runIndex) return a.runIndex - b.runIndex;
  return a.charOffset - b.charOffset;
}

/**
 * Compute crisp per-line normalized highlight rects and reading-order text between `anchor` and `focus`.
 */
export function selectRange(
  model: PageTextModel,
  anchor: TextPosition,
  focus: TextPosition
): GeometricSelectionResult {
  if (model.runs.length === 0) {
    return { rects: [], exactText: "", start: anchor, end: focus };
  }
  const forward = compareTextPos(anchor, focus) <= 0;
  const start = forward ? anchor : focus;
  const end = forward ? focus : anchor;

  if (start.runIndex === end.runIndex && start.charOffset === end.charOffset) {
    return { rects: [], exactText: "", start, end };
  }

  interface LineSeg {
    l: number;
    t: number;
    r: number;
    b: number;
    lineIndex: number;
    runs: Array<{ run: TextRun; slice: string; l: number; r: number }>;
  }

  // Zotero `selection-flow.mjs` flow isolation: when both endpoints belong to body prose,
  // exclude intermediate running headers/footers/page numbers swept across columns.
  const anchorRun = model.runs[start.runIndex];
  const focusRun = model.runs[end.runIndex];
  const isolateBodyFlow =
    (anchorRun?.flowClass ?? "body") === "body" &&
    (focusRun?.flowClass ?? "body") === "body";

  const lineMap = new Map<number, LineSeg>();

  for (let i = start.runIndex; i <= end.runIndex; i++) {
    const run = model.runs[i];
    if (!run) continue;
    if (isolateBodyFlow && run.flowClass === "header_footer") continue;
    const c0 = i === start.runIndex ? Math.max(0, start.charOffset) : 0;
    const c1 =
      i === end.runIndex
        ? Math.min(run.str.length, end.charOffset)
        : run.str.length;
    if (c1 <= c0) continue;

    const slice = run.str.slice(c0, c1);
    const l = run.charEdges[c0] ?? run.l;
    const r = run.charEdges[c1] ?? run.r;
    if (r <= l) continue;

    let seg = lineMap.get(run.lineIndex);
    if (!seg) {
      seg = {
        l,
        t: run.t,
        r,
        b: run.b,
        lineIndex: run.lineIndex,
        runs: [],
      };
      lineMap.set(run.lineIndex, seg);
    } else {
      seg.l = Math.min(seg.l, l);
      seg.t = Math.min(seg.t, run.t);
      seg.r = Math.max(seg.r, r);
      seg.b = Math.max(seg.b, run.b);
    }
    seg.runs.push({ run, slice, l, r });
  }

  const segs = Array.from(lineMap.values()).sort(
    (a, b) => a.lineIndex - b.lineIndex
  );
  if (segs.length === 0) {
    return { rects: [], exactText: "", start, end };
  }

  // Trim slight vertical overlap between adjacent lines for clean visual seam
  for (let i = 1; i < segs.length; i++) {
    const dn = segs[i];
    const up = segs[i - 1];
    const horizOverlap = dn.l < up.r && dn.r > up.l;
    const h = Math.min(up.b - up.t, dn.b - dn.t);
    if (horizOverlap && up.b > dn.t - 0.001 && up.b - dn.t < h) {
      const mid = (up.b + dn.t) / 2;
      up.b = Math.min(up.b, mid - 0.0008);
      dn.t = Math.max(dn.t, mid + 0.0008);
    }
  }

  const rects = segs.map((s) => [
    clamp01(s.l),
    clamp01(s.t),
    clamp01(s.r),
    clamp01(s.b),
  ]);

  // Build clean reading-order text
  const textLines: string[] = [];
  for (const seg of segs) {
    let lineTxt = "";
    for (let j = 0; j < seg.runs.length; j++) {
      const part = seg.runs[j];
      if (j > 0) {
        const prev = seg.runs[j - 1];
        const avgCharW =
          (prev.r - prev.l) / Math.max(1, prev.slice.length) || 0.005;
        const gap = part.l - prev.r;
        if (
          gap > avgCharW * 0.22 &&
          !lineTxt.endsWith(" ") &&
          !part.slice.startsWith(" ")
        ) {
          lineTxt += " ";
        }
      }
      lineTxt += part.slice;
    }
    if (lineTxt) textLines.push(lineTxt);
  }

  const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
  let exactText = "";
  for (let i = 0; i < textLines.length; i++) {
    const cur = textLines[i];
    if (i === 0) {
      exactText = cur;
    } else if (
      exactText.endsWith("-") &&
      !exactText.endsWith(" -") &&
      /^[a-zA-Z]/.test(cur)
    ) {
      exactText = exactText.slice(0, -1) + cur;
    } else {
      const prevSeg = segs[i - 1];
      const curSeg = segs[i];
      const sameCol =
        prevSeg &&
        curSeg &&
        prevSeg.runs[0]?.run.columnId === curSeg.runs[0]?.run.columnId;
      const lineH = prevSeg ? Math.max(0.006, prevSeg.b - prevSeg.t) : 0.015;
      const vGap = prevSeg && curSeg ? curSeg.t - prevSeg.b : 0;
      if (sameCol && vGap > lineH * 1.15) {
        exactText += "\n\n" + cur;
      } else {
        const lastCh = exactText.slice(-1);
        const firstCh = cur.slice(0, 1);
        const joinCjk = CJK_CHAR_RE.test(lastCh) && CJK_CHAR_RE.test(firstCh);
        if (joinCjk || exactText.endsWith(" ") || cur.startsWith(" ")) {
          exactText += cur;
        } else {
          exactText += " " + cur;
        }
      }
    }
  }

  return { rects, exactText: exactText.trim(), start, end };
}

const WORD_CHAR_RE = /[\p{L}\p{N}_'-]/u;
const CJK_IDEOGRAPH_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/**
 * Collapse intra-paragraph hard line wraps while preserving intentional
 * double-newline paragraph boundaries, so copied PDF quotes stay valid
 * single- or multi-paragraph Markdown blockquotes.
 */
export function normalizeQuoteText(raw: string): string {
  const normalized = String(raw || "")
    .replace(/\r\n?/g, "\n")
    .trim();
  if (!normalized) return "";
  const paragraphs = normalized.split(/\n{2,}/);
  return paragraphs
    .map((para) => {
      const lines = para
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      let out = "";
      for (let i = 0; i < lines.length; i++) {
        const cur = lines[i];
        if (i === 0) {
          out = cur;
        } else if (
          out.endsWith("-") &&
          !out.endsWith(" -") &&
          /^[a-zA-Z]/.test(cur)
        ) {
          out = out.slice(0, -1) + cur;
        } else if (
          CJK_IDEOGRAPH_RE.test(out.slice(-1)) &&
          CJK_IDEOGRAPH_RE.test(cur.slice(0, 1))
        ) {
          out += cur;
        } else {
          out += " " + cur;
        }
      }
      return out.replace(/[ \t]{2,}/g, " ").trim();
    })
    .filter(Boolean)
    .join("\n\n");
}

/** Format a PDF excerpt as a clean Obsidian Markdown blockquote that never breaks across lines. */
export function formatMarkdownBlockquote(
  rawExcerpt: string,
  citationSuffix: string
): string {
  const cleaned = normalizeQuoteText(rawExcerpt);
  const suffix = citationSuffix.trim();
  if (!cleaned) {
    return suffix ? `> ${suffix}` : "";
  }
  const paragraphs = cleaned.split(/\n{2,}/);
  if (paragraphs.length === 1) {
    return suffix ? `> "${paragraphs[0]}" — ${suffix}` : `> "${paragraphs[0]}"`;
  }
  const quoted = paragraphs.map((p, idx) => {
    const open = idx === 0 ? '"' : "";
    const close = idx === paragraphs.length - 1 ? '"' : "";
    const tail = idx === paragraphs.length - 1 && suffix ? ` — ${suffix}` : "";
    return `> ${open}${p}${close}${tail}`;
  });
  return quoted.join("\n>\n");
}

export interface PageTextSearchMatch {
  rects: number[][];
  text: string;
}

/**
 * Locate every case-insensitive occurrence of `query` inside a `PageTextModel`,
 * returning normalized [x0, y0, x1, y1] highlight boxes in exact reading order.
 */
export function findTextMatchesInModel(
  model: PageTextModel,
  query: string
): PageTextSearchMatch[] {
  const q = String(query || "")
    .trim()
    .toLowerCase();
  if (!q || !model || model.runs.length === 0) return [];

  let haystack = "";
  const charMap: Array<TextPosition | null> = [];

  for (let i = 0; i < model.runs.length; i++) {
    const run = model.runs[i];
    if (!run || !run.str) continue;
    if (i > 0) {
      const prev = model.runs[i - 1];
      if (prev) {
        const sameLine = prev.lineIndex === run.lineIndex;
        const avgCharW =
          (prev.r - prev.l) / Math.max(1, prev.str.length) || 0.005;
        const gap = run.l - prev.r;
        const needsSpace =
          !haystack.endsWith(" ") &&
          !run.str.startsWith(" ") &&
          (!sameLine || gap > avgCharW * 0.22);
        if (needsSpace) {
          const prevLast = haystack.slice(-1);
          const curFirst = run.str.slice(0, 1);
          const hyphenWrap =
            !sameLine &&
            prevLast === "-" &&
            !haystack.endsWith(" -") &&
            /^[a-zA-Z]/.test(curFirst);
          const cjkJoin =
            !sameLine &&
            CJK_IDEOGRAPH_RE.test(prevLast) &&
            CJK_IDEOGRAPH_RE.test(curFirst);
          if (hyphenWrap) {
            // Strip soft line-wrap hyphen for matching across wrapped words
            haystack = haystack.slice(0, -1);
            charMap.pop();
          } else if (!cjkJoin) {
            haystack += " ";
            charMap.push(null);
          }
        }
      }
    }
    for (let c = 0; c < run.str.length; c++) {
      haystack += run.str[c];
      charMap.push({ runIndex: i, charOffset: c });
    }
  }

  const lower = haystack.toLowerCase();
  const matches: PageTextSearchMatch[] = [];
  let from = 0;
  while (from <= lower.length - q.length) {
    const hitIdx = lower.indexOf(q, from);
    if (hitIdx < 0) break;
    const hitEnd = hitIdx + q.length;
    from = hitIdx + Math.max(1, q.length);

    let startPos: TextPosition | null = null;
    for (let k = hitIdx; k < hitEnd; k++) {
      if (charMap[k]) {
        startPos = charMap[k];
        break;
      }
    }
    let endPos: TextPosition | null = null;
    for (let k = hitEnd - 1; k >= hitIdx; k--) {
      if (charMap[k]) {
        endPos = {
          runIndex: charMap[k]!.runIndex,
          charOffset: charMap[k]!.charOffset + 1,
        };
        break;
      }
    }
    if (!startPos || !endPos) continue;
    const sel = selectRange(model, startPos, endPos);
    if (sel.rects.length > 0) {
      matches.push({
        rects: sel.rects,
        text: sel.exactText || haystack.slice(hitIdx, hitEnd),
      });
    }
  }

  return matches;
}

/** Double-click word selection in normalized coordinates. */
export function selectWordAt(
  model: PageTextModel,
  nx: number,
  ny: number
): GeometricSelectionResult | null {
  const pos = hitTestPoint(model, nx, ny);
  if (!pos) return null;
  const run = model.runs[pos.runIndex];
  if (!run || !run.str) return null;

  const idx = Math.min(run.str.length - 1, Math.max(0, pos.charOffset));
  const line = model.lines[run.lineIndex];
  if (!line) return null;

  // Flatten line runs into character tokens to allow words spanning run boundaries
  const flatChars: Array<{ runIndex: number; charOffset: number; ch: string }> =
    [];
  let targetFlatIdx = 0;
  for (const rIdx of line.runIndices) {
    const r = model.runs[rIdx];
    const prevRun =
      flatChars.length > 0
        ? model.runs[flatChars[flatChars.length - 1].runIndex]
        : null;
    if (prevRun) {
      const avgW =
        (prevRun.r - prevRun.l) / Math.max(1, prevRun.str.length) || 0.005;
      if (r.l - prevRun.r > avgW * 0.22) {
        flatChars.push({
          runIndex: prevRun.orderIndex,
          charOffset: prevRun.str.length,
          ch: " ",
        });
      }
    }
    for (let c = 0; c < r.str.length; c++) {
      if (r.orderIndex === run.orderIndex && c === idx) {
        targetFlatIdx = flatChars.length;
      }
      flatChars.push({ runIndex: r.orderIndex, charOffset: c, ch: r.str[c] });
    }
  }
  if (flatChars.length === 0) return null;

  const targetCh = flatChars[targetFlatIdx]?.ch ?? " ";
  const isWord = WORD_CHAR_RE.test(targetCh);
  let left = targetFlatIdx;
  let right = targetFlatIdx;
  if (CJK_IDEOGRAPH_RE.test(targetCh)) {
    let segmented = false;
    if (
      typeof Intl !== "undefined" &&
      typeof (Intl as unknown as { Segmenter?: unknown }).Segmenter ===
        "function"
    ) {
      try {
        const fullStr = flatChars.map((fc) => fc.ch).join("");
        const SegmenterCtor = (
          Intl as unknown as {
            Segmenter: new (
              locale: string,
              opts: { granularity: "word" }
            ) => {
              segment: (
                input: string
              ) => Iterable<{ index: number; segment: string }>;
            };
          }
        ).Segmenter;
        const seg = new SegmenterCtor("zh", { granularity: "word" });
        for (const part of seg.segment(fullStr)) {
          const segEnd = part.index + part.segment.length - 1;
          if (targetFlatIdx >= part.index && targetFlatIdx <= segEnd) {
            left = part.index;
            right = segEnd;
            segmented = true;
            break;
          }
        }
      } catch {
        segmented = false;
      }
    }
    if (!segmented) {
      // Graceful fallback when Intl.Segmenter is unavailable: expand to contiguous
      // CJK punctuation/whitespace boundaries, capped to a 4–6 char phrase window.
      let runStart = targetFlatIdx;
      let runEnd = targetFlatIdx;
      while (
        runStart > 0 &&
        CJK_IDEOGRAPH_RE.test(flatChars[runStart - 1].ch)
      ) {
        runStart--;
      }
      while (
        runEnd + 1 < flatChars.length &&
        CJK_IDEOGRAPH_RE.test(flatChars[runEnd + 1].ch)
      ) {
        runEnd++;
      }
      const runLen = runEnd - runStart + 1;
      if (runLen <= 6) {
        left = runStart;
        right = runEnd;
      } else {
        const windowSize = 4;
        let winL = Math.max(runStart, targetFlatIdx - 1);
        let winR = winL + windowSize - 1;
        if (winR > runEnd) {
          winR = runEnd;
          winL = Math.max(runStart, winR - windowSize + 1);
        }
        left = winL;
        right = winR;
      }
    }
  } else if (isWord) {
    while (left > 0 && WORD_CHAR_RE.test(flatChars[left - 1].ch)) left--;
    while (
      right + 1 < flatChars.length &&
      WORD_CHAR_RE.test(flatChars[right + 1].ch)
    )
      right++;
  }

  const startToken = flatChars[left];
  const endToken = flatChars[right];
  return selectRange(
    model,
    { runIndex: startToken.runIndex, charOffset: startToken.charOffset },
    { runIndex: endToken.runIndex, charOffset: endToken.charOffset + 1 }
  );
}

/** Triple-click line / paragraph selection in normalized coordinates. */
export function selectLineOrParagraphAt(
  model: PageTextModel,
  nx: number,
  ny: number
): GeometricSelectionResult | null {
  const pos = hitTestPoint(model, nx, ny);
  if (!pos) return null;
  const anchorRun = model.runs[pos.runIndex];
  if (!anchorRun) return null;
  const colId = anchorRun.columnId;
  const colLines = model.lines.filter((l) => l.columnId === colId);
  const localIdx = colLines.findIndex(
    (l) => l.lineIndex === anchorRun.lineIndex
  );
  if (localIdx < 0) return null;

  const lineHeights = colLines.map((l) => l.b - l.t);
  const medH = median(lineHeights, 0.015);
  const maxParaGap = medH * 0.9;

  let startLocal = localIdx;
  while (startLocal > 0) {
    const cur = colLines[startLocal];
    const prev = colLines[startLocal - 1];
    const gap = cur.t - prev.b;
    const hRatio =
      Math.max(cur.b - cur.t, prev.b - prev.t) /
      Math.max(1e-4, Math.min(cur.b - cur.t, prev.b - prev.t));
    if (gap > maxParaGap || hRatio > 1.35) break;
    startLocal--;
  }

  let endLocal = localIdx;
  while (endLocal + 1 < colLines.length) {
    const cur = colLines[endLocal];
    const next = colLines[endLocal + 1];
    const gap = next.t - cur.b;
    const hRatio =
      Math.max(cur.b - cur.t, next.b - next.t) /
      Math.max(1e-4, Math.min(cur.b - cur.t, next.b - next.t));
    if (gap > maxParaGap || hRatio > 1.35) break;
    endLocal++;
  }

  const firstLine = colLines[startLocal];
  const lastLine = colLines[endLocal];
  const firstRunIdx = firstLine.runIndices[0];
  const lastRunIdx = lastLine.runIndices[lastLine.runIndices.length - 1];
  const lastRun = model.runs[lastRunIdx];
  if (firstRunIdx === undefined || !lastRun) return null;

  return selectRange(
    model,
    { runIndex: firstRunIdx, charOffset: 0 },
    { runIndex: lastRunIdx, charOffset: lastRun.str.length }
  );
}

const BILINGUAL_HEADING_MAP: ReadonlyArray<[RegExp, readonly string[]]> = [
  [/\babstract\b/i, ["摘要"]],
  [/\bintroduction\b/i, ["引言", "简介", "导言", "背景"]],
  [/\bbackground\b/i, ["背景", "研究背景"]],
  [
    /\b(?:materials?\s+and\s+methods?|patients?\s+and\s+methods?|methods?)\b/i,
    [
      "材料与方法",
      "材料和方法",
      "患者与方法",
      "对象与方法",
      "研究方法",
      "方法",
    ],
  ],
  [/\bcase\s+reports?\b/i, ["案例报告", "病例报告", "病例介绍"]],
  [/\b(?:results?|findings?)\b/i, ["结果", "研究结果"]],
  [/\bdiscussion\b/i, ["讨论"]],
  [/\bconclusions?\b/i, ["结论"]],
  [/\blimitations?\b/i, ["局限性", "局限"]],
  [/\breferences?\b/i, ["参考文献"]],
  [/\backnowledg(?:e)?ments?\b/i, ["致谢", "鸣谢"]],
];

function normHeadingKey(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\s\u00a0.,:;·\-—–_()（）[\]【】]+/g, "")
    .trim();
}

/**
 * Resolve an English OCR outline/object `origRect` onto the rendered Chinese
 * translated PDF's `PageTextModel`, compensating for elastic layout shifts.
 */
export function resolveTranslatedHeadingRect(
  model: PageTextModel | null | undefined,
  origRect: number[],
  title?: string,
  translatedTitle?: string
): number[] {
  if (!model || model.lines.length === 0 || origRect.length < 4) {
    return origRect;
  }
  const [ox0, oy0, ox1, oy1] = origRect;
  const origCx = (ox0 + ox1) / 2;
  const origCy = (oy0 + oy1) / 2;
  const origW = Math.max(0.02, ox1 - ox0);

  const needles: Array<{ norm: string; weight: number }> = [];
  const pushNeedle = (raw: string | undefined, weight: number) => {
    const n = normHeadingKey(String(raw ?? ""));
    if (n.length >= 2 && !needles.some((x) => x.norm === n)) {
      needles.push({ norm: n, weight });
    }
  };
  pushNeedle(translatedTitle, 10);
  const rawTitle = String(title ?? "").trim();
  if (rawTitle) {
    pushNeedle(rawTitle, 7);
    for (const [re, syns] of BILINGUAL_HEADING_MAP) {
      if (re.test(rawTitle)) {
        for (const syn of syns) pushNeedle(syn, 8);
      }
    }
    const patM = rawTitle.match(/\b(patient|case)\s*(\d+)\b/i);
    if (patM) {
      pushNeedle(`患者${patM[2]}`, 9);
      pushNeedle(`病例${patM[2]}`, 9);
    }
    const objM = rawTitle.match(/\b(figure|fig\.?|table|tab\.?)\s*(s?\d+)/i);
    if (objM) {
      const zhPrefix = /^t/i.test(objM[1]) ? "表" : "图";
      pushNeedle(`${zhPrefix}${objM[2]}`, 9);
    }
    const numM = rawTitle.match(/^\s*(\d+(?:\.\d+)*)\b/);
    if (numM) pushNeedle(numM[1], 4);
  }

  const lineText = (line: TextLine): string =>
    line.runIndices
      .map((idx) => model.runs[idx]?.str ?? "")
      .join(" ")
      .trim();

  const lineHeights = model.lines
    .map((ln) => Math.max(0.004, ln.b - ln.t))
    .filter((h) => h < 0.08);
  const medH = median(lineHeights, 0.015);

  const colScore = (l: number, r: number): number => {
    const overlap = Math.min(r, ox1) - Math.max(l, ox0);
    if (overlap > 0.02) return 3.0;
    const sameHalf =
      (origCx < 0.5 && (l + r) / 2 < 0.52) ||
      (origCx >= 0.5 && (l + r) / 2 >= 0.48);
    if (origW > 0.55 || sameHalf) return 1.5;
    return -4.0;
  };

  let bestScore = 0;
  let bestRect: number[] | null = null;

  const evalCandidate = (
    text: string,
    l: number,
    t: number,
    r: number,
    b: number,
    gapAbove: number
  ) => {
    const cy = (t + b) / 2;
    const dy = Math.abs(cy - origCy);
    if (dy > 0.35) return;
    const nLine = normHeadingKey(text);
    if (!nLine) return;
    const cScore = colScore(l, r);
    const prox = (1 - dy / 0.35) * 2.5;
    let textScore = 0;
    for (const nd of needles) {
      if (nLine === nd.norm) {
        textScore = Math.max(textScore, nd.weight + 4.0);
      } else if (
        nLine.startsWith(nd.norm) ||
        (nd.norm.length >= 3 && nLine.includes(nd.norm))
      ) {
        const tightness =
          nLine.length <= nd.norm.length + 6
            ? 2.8
            : nLine.length <= nd.norm.length + 18
              ? 1.0
              : -1.5;
        textScore = Math.max(textScore, nd.weight + tightness);
      } else if (nLine.length >= 4 && nd.norm.includes(nLine)) {
        textScore = Math.max(textScore, nd.weight - 1.5);
      }
    }
    if (textScore > 0) {
      const total = textScore + cScore + prox;
      if (total > bestScore) {
        bestScore = total;
        bestRect = [l, t, r, b];
      }
      return;
    }
    // Structural heading fallback within tight vertical window when no text match exists
    if (dy <= 0.14 && cScore >= 1.5 && nLine.length <= 28) {
      const h = b - t;
      const w = r - l;
      const isLarge = h >= medH * 1.08;
      const isShortStandalone =
        w <= Math.max(0.28, origW * 1.15) && gapAbove >= medH * 0.45;
      if (isLarge || isShortStandalone) {
        const total =
          (isLarge ? 2.6 : 1.8) + cScore * 0.5 + (1 - dy / 0.14) * 2.0;
        if (total > bestScore) {
          bestScore = total;
          bestRect = [l, t, r, b];
        }
      }
    }
  };

  for (let i = 0; i < model.lines.length; i++) {
    const ln = model.lines[i];
    const prev = i > 0 ? model.lines[i - 1] : null;
    const gapAbove =
      prev && prev.columnId === ln.columnId ? Math.max(0, ln.t - prev.b) : medH;
    const txt = lineText(ln);
    evalCandidate(txt, ln.l, ln.t, ln.r, ln.b, gapAbove);
    // Also test wrapped 2-line heading pairs in the same column
    if (i + 1 < model.lines.length) {
      const nxt = model.lines[i + 1];
      if (
        nxt.columnId === ln.columnId &&
        nxt.t - ln.b >= -medH * 0.3 &&
        nxt.t - ln.b <= medH * 0.9
      ) {
        const pairTxt = `${txt} ${lineText(nxt)}`.trim();
        evalCandidate(
          pairTxt,
          Math.min(ln.l, nxt.l),
          Math.min(ln.t, nxt.t),
          Math.max(ln.r, nxt.r),
          Math.max(ln.b, nxt.b),
          gapAbove
        );
      }
    }
  }

  const resolvedRect = bestRect as number[] | null;
  if (!resolvedRect || bestScore < 4.5) return origRect;
  const [rl, rt, rr, rb] = resolvedRect;
  return [
    Math.max(0, rl - 0.004),
    Math.max(0, rt - 0.003),
    Math.min(1, rr + 0.006),
    Math.min(1, rb + 0.003),
  ];
}

/** Locate a heading line on a page by TOC title when native PDF outline has no bbox. */
export function findHeadingRectByTitle(
  model: PageTextModel,
  title: string,
  titleZh?: string
): number[] | null {
  if (!model?.lines?.length) return null;
  const targets = [title, titleZh]
    .map((s) => normHeadingKey(String(s ?? "")))
    .filter((s) => s.length >= 2);
  if (targets.length === 0) return null;
  const numM = String(title ?? "").match(/^\s*(\d+(?:\.\d+)+)\b/);
  const numTok = numM ? numM[1].replace(/\./g, "") : "";
  const lineText = (ln: TextLine) =>
    ln.runIndices.map((idx) => model.runs[idx]?.str ?? "").join(" ");
  let bestScore = 0;
  let bestRect: number[] | null = null;
  const evalLine = (
    text: string,
    l: number,
    t: number,
    r: number,
    b: number
  ) => {
    const key = normHeadingKey(text);
    if (!key) return;
    let sc = 0;
    for (const tg of targets) {
      if (key === tg) sc = Math.max(sc, 14);
      else if (key.startsWith(tg) || (tg.length >= 4 && key.includes(tg)))
        sc = Math.max(sc, key.length <= tg.length + 10 ? 11 : 7);
      else if (key.length >= 5 && tg.startsWith(key)) sc = Math.max(sc, 8);
    }
    if (sc === 0 && numTok && key.startsWith(numTok)) sc = 6;
    if (sc > bestScore) {
      bestScore = sc;
      bestRect = [
        Math.max(0, l - 0.004),
        Math.max(0, t - 0.003),
        Math.min(1, r + 0.006),
        Math.min(1, b + 0.003),
      ];
    }
  };
  for (let i = 0; i < model.lines.length; i++) {
    const ln = model.lines[i];
    if (ln.flowClass === "header_footer") continue;
    const txt = lineText(ln);
    evalLine(txt, ln.l, ln.t, ln.r, ln.b);
    const nxt = model.lines[i + 1];
    if (nxt && nxt.columnId === ln.columnId && nxt.t - ln.b <= 0.03) {
      evalLine(
        `${txt} ${lineText(nxt)}`,
        Math.min(ln.l, nxt.l),
        Math.min(ln.t, nxt.t),
        Math.max(ln.r, nxt.r),
        Math.max(ln.b, nxt.b)
      );
    }
  }
  return bestScore >= 6 ? bestRect : null;
}
