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

/**
 * Apply Oklab dark-mode pixel transform to a 2D image buffer in place.
 * Uses a zero-GC direct-mapped 2048-entry cache so text/vector pages process
 * dramatically faster than naive per-pixel math.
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

  // Direct-mapped packed RGB cache (key = 0x1000000 | r<<16 | g<<8 | b so 0 is empty)
  const cacheKeys = new Uint32Array(CACHE_SIZE);
  const cacheVals = new Uint32Array(CACHE_SIZE);
  const mask = CACHE_SIZE - 1;
  const len = width * height * 4;

  for (let i = 0; i < len; i += 4) {
    if (data[i + 3] < 8) continue;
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

/**
 * Transform a rendered PDF `<canvas>` in place for dark-mode reading.
 * Gracefully returns `"fallback"` if pixel readback is unavailable (e.g.,
 * jsdom/headless mocks or tainted canvases), allowing CSS fallback rules to apply.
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
    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const result = applyOklabDarkModeToImageData(
      imgData.data,
      imgData.width,
      imgData.height,
      opts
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
