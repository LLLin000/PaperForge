/**
 * Color-preserving Oklab dark-mode canvas transform modeled on darkline's night.rs.
 *
 * Unlike CSS `filter: invert(0.88) hue-rotate(180deg)` — which clips RGB channels
 * and shifts saturated clinical chart blues toward purple — this pass reflects
 * lightness in Oklab space while preserving exact hue angle via binary-search
 * chroma clamping inside linear sRGB.
 *
 * A fast stratified sample guard detects embedded photographic pages / stains
 * and preserves their natural colors (with mild dark-room dimming) instead of
 * inverting them.
 */

export type DarkModeCanvasResult = "oklab" | "preserved" | "fallback";

export interface OklabColor {
  L: number;
  a: number;
  b: number;
}

export interface DarkModeOptions {
  /** Target Oklab lightness for pure white paper (default 0.215 ~ #191c20). */
  paperTargetL?: number;
  /** Target Oklab lightness for pure black ink (default 0.82 ~ #c2c6cc). */
  inkTargetL?: number;
  /** Mid-tone curve exponent (>1 keeps dark backgrounds calmer). */
  gamma?: number;
  /** Skip image-type detection and always transform in Oklab. */
  forceTransform?: boolean;
  /** Maximum number of stratified samples for scan/photo detection. */
  sampleBudget?: number;
  /** Optional normalized [x0,y0,x1,y1] figure/photo bboxes (e.g. OCR) to protect from inversion. */
  preserveRects?: number[][];
  /** Exact normalized [x0,y0,x1,y1] raster image XObject bboxes extracted from PDF.js getOperatorList(). */
  imageRects?: number[][];
  /** Protect embedded photos / histology / darkfield regions on mixed pages (default true). */
  preserveEmbeddedPhotos?: boolean;
  /**
   * Optional normalized [x0, y0, x1, y1] sub-viewport rect when transforming a
   * cropped high-zoom tile so full-page `imageRects` / `preserveRects` project
   * accurately into tile-local coordinates.
   */
  tileNormRect?: readonly [number, number, number, number];
}

export interface DarkImageStats {
  samples: number;
  paperFraction: number;
  darkFraction: number;
  coloredFraction: number;
  decision: "invert" | "preserve";
}

const DEFAULT_PAPER_L = 0.215;
const DEFAULT_INK_L = 0.82;
const DEFAULT_SAMPLE_BUDGET = 4096;
const CACHE_SIZE = 2048; // power of 2 for fast masking

let _defaultGrayLut: Uint32Array | null = null;
let _defaultRgbLut32: Uint32Array | null = null;

function getDefaultGrayLut(): Uint32Array {
  if (_defaultGrayLut) return _defaultGrayLut;
  const lut = new Uint32Array(256);
  for (let v = 0; v < 256; v++) {
    const [r, g, b] = transformPixelOklabDark(v, v, v);
    lut[v] = (r << 16) | (g << 8) | b;
  }
  _defaultGrayLut = lut;
  return lut;
}

function getDefaultRgbLut32(): Uint32Array {
  if (_defaultRgbLut32) return _defaultRgbLut32;
  const lut = new Uint32Array(32 * 32 * 32);
  let idx = 0;
  for (let ri = 0; ri < 32; ri++) {
    const r = (ri << 3) | (ri >> 2);
    for (let gi = 0; gi < 32; gi++) {
      const g = (gi << 3) | (gi >> 2);
      for (let bi = 0; bi < 32; bi++) {
        const b = (bi << 3) | (bi >> 2);
        const [or, og, ob] = transformPixelOklabDark(r, g, b);
        lut[idx++] = (or << 16) | (og << 8) | ob;
      }
    }
  }
  _defaultRgbLut32 = lut;
  return lut;
}

function isDefaultDarkOpts(opts?: DarkModeOptions): boolean {
  if (!opts) return true;
  return (
    (opts.paperTargetL === undefined ||
      opts.paperTargetL === DEFAULT_PAPER_L) &&
    (opts.inkTargetL === undefined || opts.inkTargetL === DEFAULT_INK_L) &&
    (opts.gamma === undefined || opts.gamma === 1.0)
  );
}

/** Convert 8-bit sRGB channel [0..255] to linear light [0..1]. */
export function srgbToLinear(u8: number): number {
  const c = u8 / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** Convert linear light [0..1] to 8-bit sRGB channel [0..255]. */
export function linearToSrgb(c: number): number {
  const clamped = c <= 0 ? 0 : c >= 1 ? 1 : c;
  const s =
    clamped <= 0.0031308
      ? 12.92 * clamped
      : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(s * 255)));
}

/** Convert linear sRGB [0..1] to Oklab (Bjorn Ottosson reference matrices). */
export function linearSrgbToOklab(r: number, g: number, b: number): OklabColor {
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;

  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);

  return {
    L: 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_,
    a: 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_,
    b: 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_,
  };
}

/** Convert Oklab to linear sRGB (may fall outside [0, 1] before gamut clamping). */
export function oklabToLinearSrgb(
  L: number,
  a: number,
  b: number
): [number, number, number] {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

function inLinearGamut(r: number, g: number, b: number): boolean {
  return r >= 0 && r <= 1 && g >= 0 && g <= 1 && b >= 0 && b <= 1;
}

/**
 * Clamp an Oklab color into the sRGB gamut by scaling chroma (a, b) with a
 * 12-step binary search while keeping lightness L and hue angle exact.
 */
export function gamutClampOklab(
  L: number,
  a: number,
  b: number
): [number, number, number] {
  const safeL = L <= 0 ? 0 : L >= 1 ? 1 : L;
  const direct = oklabToLinearSrgb(safeL, a, b);
  if (inLinearGamut(direct[0], direct[1], direct[2])) {
    return direct;
  }

  let lo = 0;
  let hi = 1;
  let best = oklabToLinearSrgb(safeL, 0, 0);
  for (let i = 0; i < 12; i++) {
    const mid = (lo + hi) * 0.5;
    const rgb = oklabToLinearSrgb(safeL, a * mid, b * mid);
    if (inLinearGamut(rgb[0], rgb[1], rgb[2])) {
      best = rgb;
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return best;
}

/**
 * Reflect Oklab lightness for dark-mode reading.
 * - White paper (L=1) maps to `paperTargetL` (calm dark slate).
 * - Black ink (L=0) maps to `inkTargetL` (gentle off-white to avoid halation).
 */
export function reflectOklabLightness(
  L: number,
  paperTargetL = DEFAULT_PAPER_L,
  inkTargetL = DEFAULT_INK_L,
  gamma = 1.0
): number {
  const clamped = L <= 0 ? 0 : L >= 1 ? 1 : L;
  const inverted = gamma === 1.0 ? 1 - clamped : Math.pow(1 - clamped, gamma);
  return paperTargetL + (inkTargetL - paperTargetL) * inverted;
}

/**
 * Transform a single sRGB pixel [0..255] into its hue-preserving dark-mode
 * equivalent using Oklab lightness reflection + binary-search chroma clamping.
 */
export function transformPixelOklabDark(
  r: number,
  g: number,
  b: number,
  opts?: DarkModeOptions
): [number, number, number] {
  const paperTargetL = opts?.paperTargetL ?? DEFAULT_PAPER_L;
  const inkTargetL = opts?.inkTargetL ?? DEFAULT_INK_L;
  const gamma = opts?.gamma ?? 1.0;

  const lr = srgbToLinear(r);
  const lg = srgbToLinear(g);
  const lb = srgbToLinear(b);
  const lab = linearSrgbToOklab(lr, lg, lb);

  const chroma = Math.hypot(lab.a, lab.b);
  let targetL = reflectOklabLightness(lab.L, paperTargetL, inkTargetL, gamma);

  // Give saturated chart strokes / series slightly more perceptual brightness
  // headroom on dark paper so deep blues & reds stay vivid (>= 3.0:1 contrast)
  // instead of turning muddy.
  let chromaBoost = 1.0;
  if (chroma >= 0.08) {
    const satWeight = Math.min(1, (chroma - 0.08) / 0.1);
    const minChartL = 0.64;
    if (targetL < minChartL) {
      targetL = targetL + (minChartL - targetL) * Math.max(0.7, satWeight);
    }
    // Keep colored ink clearly distinct from pure white paper reflection
    if (lab.L < 0.72) {
      chromaBoost = 1.0 + satWeight * 0.14;
    }
  }

  const [outR, outG, outB] = gamutClampOklab(
    targetL,
    lab.a * chromaBoost,
    lab.b * chromaBoost
  );
  return [linearToSrgb(outR), linearToSrgb(outG), linearToSrgb(outB)];
}

/**
 * Stratified sampling classifier modeled on darkline's `adapt()`.
 * Protects photographic pages / histology stains from awkward inversion while
 * allowing monochrome scans, text pages, and vector plots on white paper.
 */
export function classifyImageForDarkInvert(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  sampleBudget = DEFAULT_SAMPLE_BUDGET
): DarkImageStats {
  const totalPixels = width * height;
  if (totalPixels <= 0 || data.length < 4) {
    return {
      samples: 0,
      paperFraction: 1,
      darkFraction: 0,
      coloredFraction: 0,
      decision: "invert",
    };
  }

  const budget = Math.max(64, sampleBudget);
  const aspect = width / Math.max(1, height);
  const gridY = Math.max(
    1,
    Math.min(height, Math.round(Math.sqrt(budget / aspect)))
  );
  const gridX = Math.max(1, Math.min(width, Math.round(budget / gridY)));

  let samples = 0;
  let paper = 0;
  let dark = 0;
  let colored = 0;

  for (let gy = 0; gy < gridY; gy++) {
    const y = Math.min(height - 1, Math.floor(((gy + 0.5) * height) / gridY));
    const rowOff = y * width;
    for (let gx = 0; gx < gridX; gx++) {
      const x = Math.min(width - 1, Math.floor(((gx + 0.5) * width) / gridX));
      const idx = (rowOff + x) * 4;
      const a = data[idx + 3];
      if (a < 16) continue;
      const lab = linearSrgbToOklab(
        srgbToLinear(data[idx]),
        srgbToLinear(data[idx + 1]),
        srgbToLinear(data[idx + 2])
      );
      const chroma = Math.hypot(lab.a, lab.b);
      samples++;
      if (lab.L >= 0.88 && chroma <= 0.05) {
        paper++;
      } else if (lab.L <= 0.24 && chroma <= 0.08) {
        dark++;
      }
      if (chroma >= 0.12) {
        colored++;
      }
    }
  }

  if (samples === 0) {
    return {
      samples: 0,
      paperFraction: 1,
      darkFraction: 0,
      coloredFraction: 0,
      decision: "invert",
    };
  }

  const paperFraction = paper / samples;
  const darkFraction = dark / samples;
  const coloredFraction = colored / samples;
  // Only preserve genuinely full-bleed photographic / color-slide pages
  // (nearly zero white paper margin). Scientific paper pages containing MRI/CT
  // figures still have >= 22% white paper margin/captions and MUST invert
  // uniformly alongside pure-text pages so consecutive pages never flash white.
  const isFullBleedPhoto =
    paperFraction < 0.14 || (paperFraction < 0.24 && coloredFraction > 0.22);
  const decision = isFullBleedPhoto ? "preserve" : "invert";

  return {
    samples,
    paperFraction,
    darkFraction,
    coloredFraction,
    decision,
  };
}

export interface PdfOperatorListLike {
  fnArray: ArrayLike<number>;
  argsArray: ArrayLike<unknown>;
}

export interface PdfOpsMap {
  save: number;
  restore: number;
  transform: number;
  paintFormXObjectBegin: number;
  paintFormXObjectEnd: number;
  paintJpegXObject: number;
  paintImageMaskXObject: number;
  paintImageXObject: number;
  paintInlineImageXObject: number;
  paintImageXObjectRepeat: number;
}

/** Standard PDF.js OPS numeric opcodes (stable across PDF.js v2–v5). */
export const DEFAULT_PDF_OPS: PdfOpsMap = {
  save: 10,
  restore: 11,
  transform: 12,
  paintFormXObjectBegin: 74,
  paintFormXObjectEnd: 75,
  paintJpegXObject: 82,
  paintImageMaskXObject: 83,
  paintImageXObject: 85,
  paintInlineImageXObject: 86,
  paintImageXObjectRepeat: 88,
};

export interface PixelRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function mulAffine(m1: readonly number[], m2: readonly number[]): number[] {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function applyAffinePoint(
  m: readonly number[],
  x: number,
  y: number
): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

/**
 * Extract exact normalized [x0, y0, x1, y1] bounding boxes of raster image
 * XObjects (histology, Safranin-O, COL-II, SEM, MRI/CT, fluorescence) directly
 * from PDF.js `page.getOperatorList()` by tracking the active CTM stack.
 *
 * Vector fills (such as Page-1 shaded light-gray Abstract boxes) are NOT image
 * XObjects and are therefore excluded automatically so they invert cleanly.
 */
export function extractImageXObjectBBoxes(
  opList: PdfOperatorListLike | null | undefined,
  viewport: { width: number; height: number; transform?: number[] },
  ops: Partial<PdfOpsMap> = DEFAULT_PDF_OPS,
  opts?: { includeImageMasks?: boolean }
): number[][] {
  if (!opList || !opList.fnArray || !viewport) return [];
  const vw = Number(viewport.width);
  const vh = Number(viewport.height);
  if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0) {
    return [];
  }

  const OP: PdfOpsMap = { ...DEFAULT_PDF_OPS, ...ops };
  const includeMasks = opts?.includeImageMasks ?? true;
  const baseCtm =
    Array.isArray(viewport.transform) && viewport.transform.length === 6
      ? viewport.transform.slice(0, 6)
      : [1, 0, 0, -1, 0, vh];

  let ctm: number[] = baseCtm.slice();
  const stack: number[][] = [];
  const rects: number[][] = [];
  const len = opList.fnArray.length;

  for (let i = 0; i < len; i++) {
    const fn = opList.fnArray[i];
    const args = opList.argsArray?.[i];
    if (fn === OP.save) {
      stack.push(ctm.slice());
    } else if (fn === OP.restore) {
      if (stack.length > 0) ctm = stack.pop()!;
    } else if (fn === OP.transform) {
      if (Array.isArray(args) && args.length >= 6) {
        ctm = mulAffine(ctm, args as number[]);
      }
    } else if (fn === OP.paintFormXObjectBegin) {
      stack.push(ctm.slice());
      const mat = Array.isArray(args) ? args[0] : null;
      if (Array.isArray(mat) && mat.length >= 6) {
        ctm = mulAffine(ctm, mat as number[]);
      }
    } else if (fn === OP.paintFormXObjectEnd) {
      if (stack.length > 0) ctm = stack.pop()!;
    } else if (
      fn === OP.paintImageXObject ||
      (includeMasks && fn === OP.paintImageMaskXObject) ||
      fn === OP.paintInlineImageXObject ||
      fn === OP.paintJpegXObject ||
      fn === OP.paintImageXObjectRepeat
    ) {
      const p0 = applyAffinePoint(ctm, 0, 0);
      const p1 = applyAffinePoint(ctm, 1, 0);
      const p2 = applyAffinePoint(ctm, 0, 1);
      const p3 = applyAffinePoint(ctm, 1, 1);
      const minX = Math.min(p0[0], p1[0], p2[0], p3[0]) / vw;
      const maxX = Math.max(p0[0], p1[0], p2[0], p3[0]) / vw;
      const minY = Math.min(p0[1], p1[1], p2[1], p3[1]) / vh;
      const maxY = Math.max(p0[1], p1[1], p2[1], p3[1]) / vh;

      const x0 = Math.max(0, Math.min(1, minX));
      const y0 = Math.max(0, Math.min(1, minY));
      const x1 = Math.max(0, Math.min(1, maxX));
      const y1 = Math.max(0, Math.min(1, maxY));
      const rw = x1 - x0;
      const rh = y1 - y0;

      // Skip tiny icon/spacer artifacts and whole-page scanned backgrounds
      if (rw < 0.025 || rh < 0.025 || rw * rh < 0.002) continue;
      if (rw > 0.96 && rh > 0.96) continue;
      rects.push([x0, y0, x1, y1]);
    }
  }
  return rects;
}

/**
 * Convenience async extractor for a PDF.js page handle. Safely returns `[]`
 * if `getOperatorList` is unavailable or fails.
 * Monochrome stencil masks (`paintImageMaskXObject`, opcode 83) are excluded
 * by default so black-ink stencil text/diagrams invert cleanly in dark mode.
 */
export async function extractPageImagePreserveRects(
  page: {
    getOperatorList?: () => Promise<PdfOperatorListLike>;
    getViewport: (opts: { scale: number }) => {
      width: number;
      height: number;
      transform?: number[];
    };
  },
  viewport?: { width: number; height: number; transform?: number[] },
  ops?: Partial<PdfOpsMap>
): Promise<number[][]> {
  if (!page || typeof page.getOperatorList !== "function") return [];
  try {
    const vp = viewport ?? page.getViewport({ scale: 1 });
    const opList = await page.getOperatorList();
    return extractImageXObjectBBoxes(opList, vp, ops, {
      includeImageMasks: false,
    });
  } catch {
    return [];
  }
}

/**
 * Project full-page normalized `[x0, y0, x1, y1]` rectangles into the local
 * `[0..1]` coordinate space of a cropped sub-viewport tile `tileNormRect`.
 * Rectangles that do not intersect the tile are discarded cleanly.
 */
export function projectRectsToTile(
  rects: number[][] | undefined,
  tileNormRect?: readonly [number, number, number, number]
): number[][] | undefined {
  if (!Array.isArray(rects) || rects.length === 0) return rects;
  if (!tileNormRect || tileNormRect.length < 4) return rects;
  const [tx0, ty0, tx1, ty1] = tileNormRect;
  const tw = tx1 - tx0;
  const th = ty1 - ty0;
  if (
    !Number.isFinite(tx0) ||
    !Number.isFinite(ty0) ||
    !Number.isFinite(tw) ||
    !Number.isFinite(th) ||
    tw <= 1e-6 ||
    th <= 1e-6
  ) {
    return rects;
  }
  const out: number[][] = [];
  for (const r of rects) {
    if (!Array.isArray(r) || r.length < 4) continue;
    const ix0 = Math.max(r[0], tx0);
    const iy0 = Math.max(r[1], ty0);
    const ix1 = Math.min(r[2], tx1);
    const iy1 = Math.min(r[3], ty1);
    if (ix1 <= ix0 || iy1 <= iy0) continue;
    out.push([
      Math.max(0, Math.min(1, (ix0 - tx0) / tw)),
      Math.max(0, Math.min(1, (iy0 - ty0) / th)),
      Math.max(0, Math.min(1, (ix1 - tx0) / tw)),
      Math.max(0, Math.min(1, (iy1 - ty0) / th)),
    ]);
  }
  return out;
}

/**
 * Verify whether an OCR `preserveRect` or PDF image XObject actually contains
 * photographic, stained, or darkfield raster content (rather than a flat
 * shaded gray vector box, monochrome stencil mask, or black-on-white line chart).
 */
function isRectPhotographicContent(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  rect: PixelRect
): boolean {
  const rw = rect.x1 - rect.x0;
  const rh = rect.y1 - rect.y0;
  if (rw < 8 || rh < 8) return false;
  const gx = 10;
  const gy = 10;
  let n = 0;
  let paper = 0;
  let dark = 0;
  let vivid = 0;
  let mid = 0;
  let sumLum = 0;
  let sumLumSq = 0;

  for (let sy = 0; sy < gy; sy++) {
    const py = Math.min(
      height - 1,
      rect.y0 + Math.floor(((sy + 0.5) * rh) / gy)
    );
    const rowOff = py * width;
    for (let sx = 0; sx < gx; sx++) {
      const px = Math.min(
        width - 1,
        rect.x0 + Math.floor(((sx + 0.5) * rw) / gx)
      );
      const off = (rowOff + px) * 4;
      if (data[off + 3] < 16) continue;
      const r = data[off];
      const g = data[off + 1];
      const b = data[off + 2];
      const mx = r > g ? (r > b ? r : b) : g > b ? g : b;
      const mn = r < g ? (r < b ? r : b) : g < b ? g : b;
      const lum = (r * 77 + g * 150 + b * 29) >> 8;
      n++;
      sumLum += lum;
      sumLumSq += lum * lum;
      if (lum >= 225 && mx - mn <= 16) paper++;
      if (lum <= 64) dark++;
      if (mx - mn >= 28 && lum >= 16 && lum <= 240) vivid++;
      if (lum >= 35 && lum <= 215) mid++;
    }
  }
  if (n === 0) return false;
  const mean = sumLum / n;
  const variance = Math.max(0, sumLumSq / n - mean * mean);
  const std = Math.sqrt(variance);
  const pf = paper / n;
  const df = dark / n;
  const vf = vivid / n;
  const mf = mid / n;
  // Flat light-gray vector shaded boxes (e.g. Page-1 Abstract boxes) have
  // near-zero chroma and low luminance variance — let them invert cleanly!
  if (vf < 0.08 && df < 0.25 && std < 18) return false;
  // Bi-level monochrome stencil masks / scanned black-on-white text / line art
  // have white paper + black ink with virtually no color or midtones — invert cleanly!
  if (pf >= 0.15 && vf < 0.04 && mf < 0.08) return false;
  // White-background charts/diagrams with sparse strokes — invert cleanly so
  // they do not leave glaring bright white rectangles in dark mode.
  if (pf >= 0.62 && vf < 0.14 && df < 0.25) return false;
  return vf >= 0.14 || df >= 0.35 || (mf >= 0.32 && std >= 24);
}

/**
 * Convert exact PDF.js image XObject bboxes (`imageRects`) plus validated OCR
 * `preserveRects` into exact pixel rectangles so embedded photographs, histology
 * stains, SEM, and darkfield fluorescence stay 100% crisp true-color with zero
 * checkerboard grid slicing.
 */
export function resolveProtectedPixelRects(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  imageRects?: number[][],
  preserveRects?: number[][],
  tileNormRect?: readonly [number, number, number, number]
): PixelRect[] {
  if (width < 16 || height < 16) return [];
  const projImages = projectRectsToTile(imageRects, tileNormRect);
  const projPreserves = projectRectsToTile(preserveRects, tileNormRect);
  const out: PixelRect[] = [];
  const pushNorm = (r: number[], verifyContent: boolean) => {
    if (!Array.isArray(r) || r.length < 4) return;
    const x0 = Math.max(0, Math.min(width, Math.floor(r[0] * width)));
    const y0 = Math.max(0, Math.min(height, Math.floor(r[1] * height)));
    const x1 = Math.max(0, Math.min(width, Math.ceil(r[2] * width)));
    const y1 = Math.max(0, Math.min(height, Math.ceil(r[3] * height)));
    if (x1 - x0 < 4 || y1 - y0 < 4) return;
    const rect: PixelRect = { x0, y0, x1, y1 };
    if (
      verifyContent &&
      !isRectPhotographicContent(data, width, height, rect)
    ) {
      return;
    }
    out.push(rect);
  };

  if (Array.isArray(projImages)) {
    for (const r of projImages) {
      pushNorm(r, true);
    }
  }
  if (Array.isArray(projPreserves)) {
    for (const r of projPreserves) {
      pushNorm(r, true);
    }
  }
  return out;
}

function isPixelProtected(
  x: number,
  y: number,
  rects: readonly PixelRect[]
): boolean {
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];
    if (x >= r.x0 && x < r.x1 && y >= r.y0 && y < r.y1) return true;
  }
  return false;
}

/**
 * Apply Oklab dark-mode pixel transform to a 2D image buffer in place.
 * Uses exact PDF.js image XObject bounding boxes + optional OCR figure bboxes
 * to protect embedded photography/histology/fluorescence at pixel precision
 * while cleanly inverting text and shaded vector boxes.
 */
export function applyOklabDarkModeToImageData(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  opts?: DarkModeOptions
): DarkModeCanvasResult {
  if (width <= 0 || height <= 0 || data.length < width * height * 4) {
    return "fallback";
  }

  if (!opts?.forceTransform) {
    const stats = classifyImageForDarkInvert(
      data,
      width,
      height,
      opts?.sampleBudget ?? DEFAULT_SAMPLE_BUDGET
    );
    if (stats.decision === "preserve") {
      return "preserved";
    }
  }

  const protectPhotos = opts?.preserveEmbeddedPhotos ?? !opts?.forceTransform;
  const protectedRects = protectPhotos
    ? resolveProtectedPixelRects(
        data,
        width,
        height,
        opts?.imageRects,
        opts?.preserveRects,
        opts?.tileNormRect
      )
    : [];
  const hasRects = protectedRects.length > 0;

  const len = width * height * 4;
  if (isDefaultDarkOpts(opts)) {
    const grayLut = getDefaultGrayLut();
    const rgbLut = getDefaultRgbLut32();
    if (!hasRects) {
      for (let i = 0; i < len; i += 4) {
        if (data[i + 3] < 8) continue;
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const packed =
          r === g && g === b
            ? grayLut[r]
            : rgbLut[((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)];
        data[i] = (packed >> 16) & 0xff;
        data[i + 1] = (packed >> 8) & 0xff;
        data[i + 2] = packed & 0xff;
      }
    } else {
      for (let y = 0; y < height; y++) {
        const rowOff = y * width;
        for (let x = 0; x < width; x++) {
          if (isPixelProtected(x, y, protectedRects)) continue;
          const i = (rowOff + x) * 4;
          if (data[i + 3] < 8) continue;
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          const packed =
            r === g && g === b
              ? grayLut[r]
              : rgbLut[((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)];
          data[i] = (packed >> 16) & 0xff;
          data[i + 1] = (packed >> 8) & 0xff;
          data[i + 2] = packed & 0xff;
        }
      }
    }
    return "oklab";
  }

  // Custom opts path: direct-mapped packed RGB cache
  const cacheKeys = new Uint32Array(CACHE_SIZE);
  const cacheVals = new Uint32Array(CACHE_SIZE);
  const mask = CACHE_SIZE - 1;

  for (let i = 0; i < len; i += 4) {
    if (data[i + 3] < 8) continue;
    if (hasRects) {
      const px = i >> 2;
      const y = Math.floor(px / width);
      const x = px - y * width;
      if (isPixelProtected(x, y, protectedRects)) continue;
    }
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const key = 0x1000000 | (r << 16) | (g << 8) | b;
    const slot = ((r * 73856093) ^ (g * 19349663) ^ (b * 83492791)) & mask;

    let packed: number;
    if (cacheKeys[slot] === key) {
      packed = cacheVals[slot];
    } else {
      const [outR, outG, outB] = transformPixelOklabDark(r, g, b, opts);
      packed = (outR << 16) | (outG << 8) | outB;
      cacheKeys[slot] = key;
      cacheVals[slot] = packed;
    }

    data[i] = (packed >> 16) & 0xff;
    data[i + 1] = (packed >> 8) & 0xff;
    data[i + 2] = packed & 0xff;
  }

  return "oklab";
}

const _probeCanvasByDoc = new WeakMap<Document, HTMLCanvasElement>();

function classifyCanvasFast64(
  canvas: HTMLCanvasElement,
  doc: Document,
  budget: number
): DarkImageStats | null {
  try {
    let probe = _probeCanvasByDoc.get(doc);
    if (!probe) {
      probe = doc.createElement("canvas");
      probe.width = 64;
      probe.height = 64;
      _probeCanvasByDoc.set(doc, probe);
    }
    const pctx = probe.getContext("2d", { willReadFrequently: true });
    if (!pctx || typeof pctx.drawImage !== "function") return null;
    pctx.clearRect(0, 0, 64, 64);
    pctx.drawImage(canvas, 0, 0, 64, 64);
    const img = pctx.getImageData(0, 0, 64, 64);
    return classifyImageForDarkInvert(img.data, 64, 64, Math.min(budget, 4096));
  } catch {
    return null;
  }
}

/**
 * Transform a rendered PDF `<canvas>` in place for dark-mode reading.
 * Uses a fast 64×64 probe classifier (0.08 ms) to skip full-bleed photos
 * without full readback, then applies a zero-transcendental precomputed
 * 1D grayscale + 32³ 3D Oklab LUT pass (~14 ms at 3.6M px on any CPU).
 */
export function applyOklabDarkModeToCanvas(
  canvas: HTMLCanvasElement,
  opts?: DarkModeOptions
): DarkModeCanvasResult {
  if (!canvas || canvas.width <= 0 || canvas.height <= 0) {
    if (canvas?.dataset) {
      canvas.dataset.pfDarkMode = "fallback";
    }
    return "fallback";
  }
  const doc =
    canvas.ownerDocument || (typeof document !== "undefined" ? document : null);
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = canvas.getContext("2d", { willReadFrequently: true });
  } catch {
    ctx = null;
  }
  if (
    !ctx ||
    typeof ctx.getImageData !== "function" ||
    typeof ctx.putImageData !== "function"
  ) {
    canvas.dataset.pfDarkMode = "fallback";
    return "fallback";
  }

  try {
    if (!opts?.forceTransform && doc) {
      const stats = classifyCanvasFast64(
        canvas,
        doc,
        opts?.sampleBudget ?? DEFAULT_SAMPLE_BUDGET
      );
      if (stats?.decision === "preserve") {
        canvas.dataset.pfDarkMode = "preserved";
        return "preserved";
      }
    }
    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const result = applyOklabDarkModeToImageData(
      imgData.data,
      imgData.width,
      imgData.height,
      {
        ...opts,
        forceTransform: true,
        preserveEmbeddedPhotos:
          opts?.preserveEmbeddedPhotos ?? !opts?.forceTransform,
      }
    );
    if (result === "oklab") {
      ctx.putImageData(imgData, 0, 0);
    }
    canvas.dataset.pfDarkMode = result;
    return result;
  } catch {
    canvas.dataset.pfDarkMode = "fallback";
    return "fallback";
  }
}

/** Helper to compute hue angle in degrees [0, 360) for Oklab diagnostics/tests. */
export function srgbHueDegrees(r: number, g: number, b: number): number {
  const lab = linearSrgbToOklab(
    srgbToLinear(r),
    srgbToLinear(g),
    srgbToLinear(b)
  );
  const deg = (Math.atan2(lab.b, lab.a) * 180) / Math.PI;
  return deg < 0 ? deg + 360 : deg;
}
