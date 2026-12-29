/**
 * AsterLab / PaperForge Design System Tokens & Scoped Theme Engine.
 * Mirrors `cellplanner-replica/prototypes/mygo-run/internal/theme/`.
 */

export type UiThemePreset = "obsidian" | "asterlab" | "zinc" | "warm";
export type UiColorMode = "follow" | "light" | "dark";
export type UiDensity = "compact" | "default" | "comfortable";

export interface UiThemeTokens {
  preset: UiThemePreset;
  dark: boolean;
  density: UiDensity;
  liquidGlass: boolean;
  canvas: string;
  surface: string;
  elevated: string;
  rail: string;
  hover: string;
  selectedRow: string;
  border: string;
  borderStrong: string;
  borderSubtle: string;
  text: string;
  textMuted: string;
  textSubtle: string;
  accent: string;
  accentHover: string;
  accentText: string;
  accentSoft: string;
  success: string;
  warning: string;
  danger: string;
  spacing: {
    s4: number;
    s8: number;
    s12: number;
    s16: number;
    s24: number;
    s32: number;
    s48: number;
  };
  typography: {
    page: number;
    section: number;
    body: number;
    data: number;
    meta: number;
  };
  controlHeight: number;
  rowHeight: number;
  radii: {
    control: number;
    panel: number;
    dialog: number;
  };
}

export const MOTION_TOKENS = {
  instant: {
    durationMs: 60,
    easing: "cubic-bezier(0.22, 1, 0.36, 1)",
    label: "MotionInstant · 60ms",
  },
  micro: {
    durationMs: 100,
    easing: "cubic-bezier(0.22, 1, 0.36, 1)",
    label: "MotionMicro · 100ms (:active 0.97)",
  },
  snappy: {
    durationMs: 160,
    easing: "cubic-bezier(0.22, 1, 0.36, 1)",
    label: "MotionSnappy · 160ms exponential",
  },
  fluid: {
    durationMs: 220,
    easing: "cubic-bezier(0.22, 1, 0.36, 1)",
    label: "MotionFluid · 220ms exponential",
  },
  hero: {
    durationMs: 260,
    easing: "cubic-bezier(0.22, 1, 0.36, 1)",
    label: "MotionHero · 260ms spatial",
  },
} as const;

const CATEGORICAL_LIGHT = [
  "#3b6fd8",
  "#2f7a4f",
  "#c47f17",
  "#7a49c4",
  "#c94a5a",
  "#1b8a88",
  "#5d6bb8",
  "#9e6235",
] as const;

const CATEGORICAL_DARK = [
  "#78a5ff",
  "#74cfa3",
  "#e2b96f",
  "#b8a5ff",
  "#f08e96",
  "#5bd0cb",
  "#9aa7f0",
  "#d99b6a",
] as const;

/** Return the 8-color accessible categorical group ladder for Light or Dark mode. */
export function categoricalPalette(dark: boolean): readonly string[] {
  return dark ? CATEGORICAL_DARK : CATEGORICAL_LIGHT;
}

export function normalizePreset(raw?: string): UiThemePreset {
  if (raw === "asterlab" || raw === "zinc" || raw === "warm") return raw;
  return "obsidian";
}

export function normalizeDensity(raw?: string): UiDensity {
  if (raw === "compact" || raw === "comfortable") return raw;
  return "default";
}

/** Resolve explicit semantic token values matching `internal/theme/theme.go`. */
export function tokensFor(
  preset: UiThemePreset,
  dark: boolean,
  density: UiDensity = "default",
  liquidGlass = false
): UiThemeTokens {
  const normPreset = normalizePreset(preset);
  const normDensity = normalizeDensity(density);

  const spacing =
    normDensity === "compact"
      ? { s4: 4, s8: 6, s12: 9, s16: 12, s24: 18, s32: 26, s48: 40 }
      : normDensity === "comfortable"
        ? { s4: 4, s8: 8, s12: 14, s16: 18, s24: 28, s32: 36, s48: 52 }
        : { s4: 4, s8: 8, s12: 12, s16: 16, s24: 24, s32: 32, s48: 48 };

  const controlHeight =
    normDensity === "compact" ? 28 : normDensity === "comfortable" ? 34 : 30;
  const rowHeight =
    normDensity === "compact" ? 30 : normDensity === "comfortable" ? 38 : 32;

  let palette: Omit<
    UiThemeTokens,
    | "preset"
    | "dark"
    | "density"
    | "liquidGlass"
    | "spacing"
    | "typography"
    | "controlHeight"
    | "rowHeight"
    | "radii"
  >;

  if (normPreset === "warm") {
    palette = dark
      ? {
          canvas: "#171614",
          surface: "#1e1d1a",
          elevated: "#242320",
          rail: "#12110f",
          hover: "#2b2925",
          selectedRow: "#2c2a25",
          border: "rgba(255, 248, 235, 0.09)",
          borderStrong: "rgba(255, 248, 235, 0.16)",
          borderSubtle: "rgba(255, 255, 255, 0.08)",
          text: "#f2efe9",
          textMuted: "#a6a096",
          textSubtle: "#958e84",
          accent: "#6dc4b0",
          accentHover: "#86d3c1",
          accentText: "#141d1a",
          accentSoft: "rgba(109, 196, 176, 0.16)",
          success: "#84c9a4",
          warning: "#f0a52b",
          danger: "#e79a9c",
        }
      : {
          canvas: "#f7f6f3",
          surface: "#ffffff",
          elevated: "#fcfbf9",
          rail: "#f1efea",
          hover: "#efece6",
          selectedRow: "#edeae3",
          border: "rgba(45, 40, 32, 0.1)",
          borderStrong: "rgba(45, 40, 32, 0.18)",
          borderSubtle: "rgba(28, 27, 24, 0.08)",
          text: "#1c1b18",
          textMuted: "#5d574f",
          textSubtle: "#6c665d",
          accent: "#2b6457",
          accentHover: "#225247",
          accentText: "#ffffff",
          accentSoft: "rgba(43, 100, 87, 0.1)",
          success: "#2f7a4f",
          warning: "#c87010",
          danger: "#a3373a",
        };
  } else if (normPreset === "zinc") {
    palette = dark
      ? {
          canvas: "#141416",
          surface: "#1c1c1f",
          elevated: "#1c1c20",
          rail: "#0f0f11",
          hover: "#26262b",
          selectedRow: "#26262b",
          border: "rgba(255, 255, 255, 0.09)",
          borderStrong: "rgba(255, 255, 255, 0.16)",
          borderSubtle: "rgba(255, 255, 255, 0.08)",
          text: "#f4f4f5",
          textMuted: "#a1a1aa",
          textSubtle: "#92929d",
          accent: "#e4e4e7",
          accentHover: "#ffffff",
          accentText: "#18181b",
          accentSoft: "rgba(244, 244, 245, 0.12)",
          success: "#74cfa3",
          warning: "#f0a52b",
          danger: "#ed939b",
        }
      : {
          canvas: "#fafafa",
          surface: "#ffffff",
          elevated: "#ffffff",
          rail: "#f4f4f5",
          hover: "#e4e4e7",
          selectedRow: "#e4e4e7",
          border: "rgba(24, 24, 27, 0.09)",
          borderStrong: "rgba(24, 24, 27, 0.16)",
          borderSubtle: "rgba(24, 24, 27, 0.07)",
          text: "#18181b",
          textMuted: "#52525b",
          textSubtle: "#62626c",
          accent: "#18181b",
          accentHover: "#27272a",
          accentText: "#ffffff",
          accentSoft: "rgba(24, 24, 27, 0.08)",
          success: "#18794e",
          warning: "#c87010",
          danger: "#c03641",
        };
  } else {
    // asterlab (AsterLab C1 Monochrome + Signal Amber) & obsidian explicit fallback
    palette = dark
      ? {
          canvas: "#0e0f12",
          surface: "#16181d",
          elevated: "#1e2027",
          rail: "#0e0f12",
          hover: "#252831",
          selectedRow: "#272a33",
          border: "rgba(255, 255, 255, 0.09)",
          borderStrong: "rgba(255, 255, 255, 0.16)",
          borderSubtle: "rgba(255, 255, 255, 0.08)",
          text: "#e9eaee",
          textMuted: "#9fa3ad",
          textSubtle: "#8e96a8",
          accent: "#f4f4f5",
          accentHover: "#e4e4e7",
          accentText: "#111215",
          accentSoft: "rgba(244, 244, 245, 0.12)",
          success: "#84c9a4",
          warning: "#f0a52b",
          danger: "#e79a9c",
        }
      : {
          canvas: "#f7f8fa",
          surface: "#ffffff",
          elevated: "#ffffff",
          rail: "#f5f6f8",
          hover: "#ededf0",
          selectedRow: "#ededf0",
          border: "rgba(20, 22, 28, 0.09)",
          borderStrong: "rgba(20, 22, 28, 0.16)",
          borderSubtle: "rgba(20, 21, 26, 0.07)",
          text: "#17181c",
          textMuted: "#585c67",
          textSubtle: "#666d7e",
          accent: "#18181b",
          accentHover: "#27272a",
          accentText: "#ffffff",
          accentSoft: "rgba(24, 24, 27, 0.08)",
          success: "#2f7a4f",
          warning: "#c87010",
          danger: "#c4383b",
        };
  }

  return {
    preset: normPreset,
    dark,
    density: normDensity,
    liquidGlass,
    ...palette,
    spacing,
    typography: {
      page: 22,
      section: 15,
      body: 13.5,
      data: 13,
      meta: 12,
    },
    controlHeight,
    rowHeight,
    radii: {
      control: 6,
      panel: 10,
      dialog: 12,
    },
  };
}

/** Trigger one crisp +/-5px attention shake (ApplyNudge). */
export function applyNudge(el: HTMLElement): void {
  el.classList.remove("pf-nudge");
  // Force style flush so repeated clicks replay cleanly.
  void el.offsetWidth;
  el.classList.add("pf-nudge");
}

export interface ThemeScopeOptions {
  preset: UiThemePreset;
  mode: UiColorMode;
  density: UiDensity;
  liquidGlass: boolean;
  reduceMotion: boolean;
  hostDark?: boolean;
}

/**
 * Scope theme, color scheme, density, material, and reduced-motion classes onto
 * a container element (used by UI Gallery previews without mutating `document.body`).
 */
export function applyThemeScope(
  el: HTMLElement,
  opts: ThemeScopeOptions
): boolean {
  const hostDark =
    opts.hostDark ??
    (typeof document !== "undefined" &&
      document.documentElement.classList.contains("theme-dark"));
  const resolvedDark =
    opts.mode === "dark" ? true : opts.mode === "light" ? false : hostDark;

  el.classList.toggle("pf-scope-dark", resolvedDark);
  el.classList.toggle("pf-scope-light", !resolvedDark);
  el.classList.toggle("theme-dark", resolvedDark);
  el.classList.toggle("theme-light", !resolvedDark);

  el.classList.toggle("pf-scope-obsidian", opts.preset === "obsidian");
  el.classList.toggle("pf-scope-asterlab", opts.preset === "asterlab");
  el.classList.toggle("pf-scope-zinc", opts.preset === "zinc");
  el.classList.toggle("pf-scope-warm", opts.preset === "warm");

  el.classList.toggle("pf-density-compact", opts.density === "compact");
  el.classList.toggle("pf-density-default", opts.density === "default");
  el.classList.toggle("pf-density-comfortable", opts.density === "comfortable");

  el.classList.toggle("pf-no-glass", !opts.liquidGlass);
  el.classList.toggle("pf-reduce-motion", opts.reduceMotion);

  return resolvedDark;
}
