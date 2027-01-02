import type { GuideImageKey } from "../assets/guide-images";

export type ReleaseNotesTier = "major" | "minor" | "patch";

export interface ReleaseNoteHighlight {
  /** Optional short tab pill label (keeps illustrated tabs on one crisp row). */
  tab?: string;
  title: string;
  desc: string;
  image: GuideImageKey | string;
  actionLabel?: string;
  actionTab?: string;
}

export interface ReleaseNoteEntry {
  version: string;
  date: string;
  tier: ReleaseNotesTier;
  title: string;
  highlights?: ReleaseNoteHighlight[];
  items?: string[];
  new_features?: string[];
  fixes?: string[];
  breaking_or_migration?: string[];
  recommended_actions?: string[];
}

export interface ParsedBaseSemver {
  major: number;
  minor: number;
  patch: number;
  base: string;
  prerelease: string;
}

export interface ResolvedReleaseNotesPlan {
  currentVersion: string;
  currentBase: string;
  upgradeTier: ReleaseNotesTier | null;
  displayMode: "illustrated" | "compact";
  primaryEntry: ReleaseNoteEntry | null;
  bundledPatchEntries: ReleaseNoteEntry[];
  autoPopup: boolean;
}

const BASE_SEMVER_RE =
  /^v?(\d+)\.(\d+)\.(\d+)(?:[-.]?((?:alpha|beta|rc)[.-]?\d+|[0-9A-Za-z.-]+))?$/i;

export function parseBaseSemver(raw: string): ParsedBaseSemver | null {
  const s = String(raw || "").trim();
  if (!s) return null;
  const m = BASE_SEMVER_RE.exec(s);
  if (!m) return null;
  const major = Number.parseInt(m[1], 10);
  const minor = Number.parseInt(m[2], 10);
  const patch = Number.parseInt(m[3], 10);
  if (
    !Number.isFinite(major) ||
    !Number.isFinite(minor) ||
    !Number.isFinite(patch)
  ) {
    return null;
  }
  return {
    major,
    minor,
    patch,
    base: `${major}.${minor}.${patch}`,
    prerelease: (m[4] || "").trim(),
  };
}

export function compareBaseSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseBaseSemver(a);
  const pb = parseBaseSemver(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  return 0;
}

export function expectedTierForVersion(version: string): ReleaseNotesTier {
  const parsed = parseBaseSemver(version);
  if (!parsed) return "patch";
  if (parsed.minor === 0 && parsed.patch === 0) return "major";
  if (parsed.patch === 0) return "minor";
  return "patch";
}

/**
 * Classifies an upgrade from `prevVersion` to `currentVersion` strictly by base X.Y.Z.
 * Returns `null` for fresh installs (`!prevVersion`), invalid versions, same base
 * version (e.g. `2.1.14-beta.11 -> 2.1.14-beta.12`), or downgrades.
 */
export function classifyUpgradeTier(
  prevVersion: string,
  currentVersion: string
): ReleaseNotesTier | null {
  const prev = parseBaseSemver(prevVersion);
  const curr = parseBaseSemver(currentVersion);
  if (!prev || !curr) return null;
  if (compareBaseSemver(prev.base, curr.base) >= 0) return null;
  if (curr.major > prev.major) return "major";
  if (curr.minor > prev.minor) return "minor";
  return "patch";
}

/**
 * Scheme A contract:
 * - Only `major` (X) or `minor` (Y) upgrades auto-pop the illustrated What's New modal.
 * - `patch` (Z) upgrades stay quiet (lightweight topbar indicator -> compact list on click).
 */
export function shouldAutoPopupReleaseNotes(
  prevVersion: string,
  currentVersion: string
): boolean {
  const tier = classifyUpgradeTier(prevVersion, currentVersion);
  return tier === "major" || tier === "minor";
}

/**
 * Resolves which release note entry (and bundled patch entries on multi-version jumps)
 * should be rendered for `prevVersion -> currentVersion`.
 */
export function resolveReleaseNotesPlan(
  prevVersion: string,
  currentVersion: string,
  entries: readonly ReleaseNoteEntry[]
): ResolvedReleaseNotesPlan {
  const currParsed = parseBaseSemver(currentVersion);
  const currentBase = currParsed?.base ?? String(currentVersion || "").trim();
  const prevParsed = parseBaseSemver(prevVersion);
  const upgradeTier = prevParsed
    ? classifyUpgradeTier(prevParsed.base, currentBase)
    : null;
  const autoPopup = prevParsed
    ? shouldAutoPopupReleaseNotes(prevParsed.base, currentBase)
    : false;

  const sortedDesc = [...entries].sort((a, b) =>
    compareBaseSemver(b.version, a.version)
  );

  // Manual open (no prior version) or exact base match fallback
  if (!prevParsed || upgradeTier === null) {
    const exact =
      sortedDesc.find((e) => {
        const p = parseBaseSemver(e.version);
        return p?.base === currentBase;
      }) ??
      sortedDesc[0] ??
      null;
    const isIllustrated =
      Boolean(exact) &&
      (exact!.tier === "major" || exact!.tier === "minor") &&
      Array.isArray(exact!.highlights) &&
      exact!.highlights.length > 0;
    return {
      currentVersion,
      currentBase,
      upgradeTier,
      displayMode: isIllustrated ? "illustrated" : "compact",
      primaryEntry: exact,
      bundledPatchEntries: [],
      autoPopup,
    };
  }

  // Upgrade range: entries in (prevBase, currentBase]
  const inRange = sortedDesc.filter((e) => {
    const p = parseBaseSemver(e.version);
    if (!p) return false;
    return (
      compareBaseSemver(p.base, prevParsed.base) > 0 &&
      compareBaseSemver(p.base, currentBase) <= 0
    );
  });

  if (upgradeTier === "major" || upgradeTier === "minor") {
    const primaryFeature =
      inRange.find((e) => e.tier === "major" || e.tier === "minor") ??
      inRange[0] ??
      sortedDesc[0] ??
      null;
    const bundledPatches = inRange.filter(
      (e) => e !== primaryFeature && e.tier === "patch"
    );
    const hasHighlights =
      Boolean(primaryFeature) &&
      Array.isArray(primaryFeature!.highlights) &&
      primaryFeature!.highlights.length > 0;
    return {
      currentVersion,
      currentBase,
      upgradeTier,
      displayMode: hasHighlights ? "illustrated" : "compact",
      primaryEntry: primaryFeature,
      bundledPatchEntries: bundledPatches,
      autoPopup,
    };
  }

  // Patch upgrade: pick newest entry matching currentBase (or highest inRange)
  const primaryPatch =
    inRange.find((e) => {
      const p = parseBaseSemver(e.version);
      return p?.base === currentBase;
    }) ??
    inRange[0] ??
    sortedDesc[0] ??
    null;
  const olderPatches = inRange.filter((e) => e !== primaryPatch);
  return {
    currentVersion,
    currentBase,
    upgradeTier,
    displayMode: "compact",
    primaryEntry: primaryPatch,
    bundledPatchEntries: olderPatches,
    autoPopup: false,
  };
}

export function collectCompactItems(entry: ReleaseNoteEntry): string[] {
  const out: string[] = [];
  const pushAll = (arr?: string[]) => {
    if (!Array.isArray(arr)) return;
    for (const s of arr) {
      const trimmed = String(s || "").trim();
      if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    }
  };
  if (Array.isArray(entry.items) && entry.items.length > 0) {
    pushAll(entry.items);
  } else {
    pushAll(entry.new_features);
    pushAll(entry.fixes);
  }
  return out;
}
