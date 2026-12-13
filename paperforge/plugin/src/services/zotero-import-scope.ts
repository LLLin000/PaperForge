export const LARGE_LIBRARY_FOLDER_GUARD_THRESHOLD = 200;

export interface ZoteroCollectionCandidate {
  key: string;
  name: string;
  item_count?: number;
  top_level?: boolean;
}

export interface ZoteroScopeEvaluation {
  explicitAll: boolean;
  /** Effective specific-folder picks: keys confirmed against the detected
   * collections, plus previously saved keys retained while detection is
   * unknown (never silently dropped, never expanded to "*"). */
  selectedKeys: string[];
  /** Saved keys that could not be verified because the collection list is
   * unknown (detection pending/failed/not found). Retained verbatim. */
  retainedUnknownKeys: string[];
  /** Saved keys confirmed absent from a known collection list. */
  staleKeys: string[];
  collectionsKnown: boolean;
  estimatedPapers: number;
  isLargeLibrary: boolean;
  requiresFolderChoice: boolean;
  canSync: boolean;
}

/** Normalize a scope selection: trim, drop empties, dedupe; "*" collapses to ["*"]. */
export function normalizeZoteroScopeSelection(
  selected: readonly unknown[] | undefined | null
): string[] {
  if (!Array.isArray(selected)) return [];
  const cleaned = Array.from(
    new Set(selected.map((s) => String(s ?? "").trim()).filter(Boolean))
  );
  return cleaned.includes("*") ? ["*"] : cleaned;
}

/** Order-insensitive scope equality after normalization ("*" collapses). */
export function zoteroScopeSelectionsEqual(
  a: readonly unknown[] | undefined | null,
  b: readonly unknown[] | undefined | null
): boolean {
  const na = normalizeZoteroScopeSelection(a);
  const nb = normalizeZoteroScopeSelection(b);
  if (na.length !== nb.length) return false;
  const setB = new Set(nb);
  return na.every((k) => setB.has(k));
}

/**
 * Parse a backend-stored `zotero_selected_collections` value the way the
 * Python sync authority does: JSON array string, comma list, or raw array.
 * Returns [] for unset/null/empty and null for malformed values.
 */
export function parseZoteroScopeStoredValue(raw: unknown): string[] | null {
  if (raw === null || raw === undefined || typeof raw === "boolean") return [];
  if (Array.isArray(raw)) return normalizeZoteroScopeSelection(raw);
  const text = String(raw).trim();
  if (!text || text.toLowerCase() === "null" || text.toLowerCase() === "none") {
    return [];
  }
  if (text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!Array.isArray(parsed)) return null;
      return normalizeZoteroScopeSelection(parsed);
    } catch {
      return null;
    }
  }
  return normalizeZoteroScopeSelection(text.split(","));
}

export interface ZoteroConfigFieldLike {
  key: string;
  value?: string | boolean | null;
  stored_value?: string | boolean | null;
  source?: string;
  environment?: string | null;
}

export interface ZoteroConfigExpectation {
  key: string;
  value: string;
  /** Absent fields may be skipped only when the expectation is not
   * necessary for the sync that is about to run (e.g. a default-valued
   * non-scope preference). Necessary expectations fail closed. */
  necessary: boolean;
}

export interface ZoteroConfigReadback {
  ok: boolean;
  mismatches: Array<{ key: string; reason: string }>;
  effectiveByKey: Map<string, string>;
}

/**
 * Verify backend config (configList readback) against what a save-and-sync
 * intended to write. Comparison uses the EFFECTIVE value (what sync will
 * actually read, including environment overrides), with scope values
 * compared as normalized selections. Any mismatch or missing necessary
 * field fails closed.
 */
export function evaluateZoteroConfigReadback(
  fields: readonly ZoteroConfigFieldLike[] | undefined,
  expectations: readonly ZoteroConfigExpectation[]
): ZoteroConfigReadback {
  const byKey = new Map(
    (Array.isArray(fields) ? fields : []).map((f) => [f.key, f])
  );
  const mismatches: Array<{ key: string; reason: string }> = [];
  const effectiveByKey = new Map<string, string>();
  for (const exp of expectations) {
    const field = byKey.get(exp.key);
    if (!field) {
      if (exp.necessary) {
        mismatches.push({
          key: exp.key,
          reason: "missing from the backend config",
        });
      }
      continue;
    }
    const effective = String(field.value ?? "").trim();
    effectiveByKey.set(exp.key, effective);
    let matches: boolean;
    if (exp.key === "zotero_selected_collections") {
      const want = parseZoteroScopeStoredValue(exp.value) ?? [];
      const got = parseZoteroScopeStoredValue(field.value);
      matches = got !== null && zoteroScopeSelectionsEqual(got, want);
    } else {
      matches = effective === exp.value.trim();
    }
    if (!matches) {
      mismatches.push({
        key: exp.key,
        reason:
          `backend effective value ${JSON.stringify(effective)}, expected ` +
          JSON.stringify(exp.value) +
          (field.source === "environment"
            ? ` (environment override ${field.environment ?? "set"} in effect)`
            : ""),
      });
    }
  }
  return { ok: mismatches.length === 0, mismatches, effectiveByKey };
}

/**
 * Evaluate whether a Zotero import scope requires explicit folder selection
 * before importing, so every user with Zotero folders chooses a scope first
 * instead of dumping the entire library directly.
 *
 * Detection state is explicit: `collectionsKnown:false` means the folder
 * list could not be enumerated (pending, failed, or not found). In that
 * state an empty/unset selection REQUIRES a choice (it must never be
 * derived into ["*"]), while a previously saved specific selection is
 * retained verbatim so a failed re-detection cannot widen or erase it.
 * A confirmed empty list (known, no collections, no saved specific keys)
 * is the only no-selection case allowed to sync the whole library.
 */
export function evaluateZoteroImportScope(args: {
  totalPapers: number;
  collections: ZoteroCollectionCandidate[];
  selected: string[] | undefined;
  collectionsKnown?: boolean;
}): ZoteroScopeEvaluation {
  const totalPapers = Math.max(0, Number(args.totalPapers || 0));
  const collections = Array.isArray(args.collections) ? args.collections : [];
  const collectionsKnown = args.collectionsKnown !== false;
  const rawSel = normalizeZoteroScopeSelection(args.selected);

  const explicitAll = rawSel.includes("*");
  const rawSpecific = rawSel.filter((k) => k !== "*");
  const availableKeys = new Set(collections.map((c) => c.key));

  const knownSelectedKeys = explicitAll
    ? []
    : rawSpecific.filter((k) => availableKeys.has(k));
  const retainedUnknownKeys = explicitAll
    ? []
    : collectionsKnown
      ? []
      : rawSpecific.filter((k) => !availableKeys.has(k));
  const staleKeys = explicitAll
    ? []
    : collectionsKnown
      ? rawSpecific.filter((k) => !availableKeys.has(k))
      : [];
  // Effective specific picks: confirmed keys plus retained unknown keys.
  const selectedKeys = Array.from(
    new Set([...knownSelectedKeys, ...retainedUnknownKeys])
  );

  const topCols = collections.filter((c) => c.top_level !== false);
  const selectableCols = topCols.length > 0 ? topCols : collections;

  const isLargeLibrary = totalPapers > LARGE_LIBRARY_FOLDER_GUARD_THRESHOLD;
  const requiresFolderChoice =
    !explicitAll &&
    selectedKeys.length === 0 &&
    (collectionsKnown
      ? selectableCols.length > 0 || rawSpecific.length > 0
      : true);

  let estimatedPapers = totalPapers;
  if (!explicitAll && selectedKeys.length > 0) {
    const pickedSet = new Set(selectedKeys);
    const rawSum = collections
      .filter((c) => pickedSet.has(c.key))
      .reduce((acc, c) => acc + Math.max(0, Number(c.item_count || 0)), 0);
    // An item can belong to multiple selected collections; never show an estimate above totalPapers.
    estimatedPapers = totalPapers > 0 ? Math.min(totalPapers, rawSum) : rawSum;
  }

  return {
    explicitAll,
    selectedKeys,
    retainedUnknownKeys,
    staleKeys,
    collectionsKnown,
    estimatedPapers,
    isLargeLibrary,
    requiresFolderChoice,
    canSync: !requiresFolderChoice,
  };
}

export interface LegacyExportFileHint {
  stem: string;
  managedBySqlite: boolean;
}

export interface VeteranZoteroPreselection {
  mode: "preserved" | "matched_legacy" | "unselected";
  selectedKeys: string[];
  matchedNames: string[];
}

const IGNORED_LEGACY_DOMAIN_STEMS = new Set([
  "",
  "unfiled",
  "unfiled_items",
  "literature",
  "literaturecontrol",
  "ai",
  "assets",
]);

/**
 * Inspect existing `exports/*.json` + `Resources/Literature/*` folders to infer
 * the domains a veteran vault already synced before upgrading.
 */
export function collectLegacyDomainNames(args: {
  exportFiles: LegacyExportFileHint[];
  literatureFolders: string[];
}): { legacyDomainNames: string[]; hasManualBbtExports: boolean } {
  const exportFiles = Array.isArray(args.exportFiles) ? args.exportFiles : [];
  const litFolders = Array.isArray(args.literatureFolders)
    ? args.literatureFolders
    : [];

  const hasManualBbtExports = exportFiles.some((f) => !f.managedBySqlite);
  const seen = new Set<string>();
  const legacyDomainNames: string[] = [];
  const pushName = (raw: string) => {
    const cleaned = String(raw || "").trim();
    const norm = cleaned.toLowerCase();
    if (!cleaned || IGNORED_LEGACY_DOMAIN_STEMS.has(norm) || seen.has(norm)) {
      return;
    }
    seen.add(norm);
    legacyDomainNames.push(cleaned);
  };

  for (const f of exportFiles) {
    if (!f.managedBySqlite) pushName(f.stem);
  }
  for (const folder of litFolders) {
    if (!String(folder || "").startsWith(".")) pushName(folder);
  }
  return { legacyDomainNames, hasManualBbtExports };
}

/**
 * Compute safe initial folder checkboxes for a veteran user migrating to Zotero SQLite:
 *  1. Preserve any existing explicit selection (`["*"]` or valid collection keys).
 *  2. Otherwise pre-select only Zotero collections matching existing vault topics/BBT exports.
 *  3. Otherwise leave unselected so the user explicitly chooses a scope before syncing.
 *
 * When `collectionsKnown:false` (detection pending/failed), a saved specific
 * selection cannot be verified against an (empty/partial) list, so it is
 * preserved verbatim instead of being dropped to a legacy match or empty.
 */
export function computeVeteranZoteroPreselection(args: {
  collections: ZoteroCollectionCandidate[];
  existingSelected?: string[];
  legacyDomainNames: string[];
  collectionsKnown?: boolean;
}): VeteranZoteroPreselection {
  const collections = Array.isArray(args.collections) ? args.collections : [];
  const collectionsKnown = args.collectionsKnown !== false;
  const rawExisting = normalizeZoteroScopeSelection(args.existingSelected);

  if (rawExisting.includes("*")) {
    return { mode: "preserved", selectedKeys: ["*"], matchedNames: [] };
  }

  if (!collectionsKnown && rawExisting.length > 0) {
    return {
      mode: "preserved",
      selectedKeys: [...rawExisting],
      matchedNames: [],
    };
  }

  const validKeySet = new Set(collections.map((c) => c.key));
  const preservedKeys = Array.from(
    new Set(rawExisting.filter((k) => validKeySet.has(k)))
  );
  if (preservedKeys.length > 0) {
    return { mode: "preserved", selectedKeys: preservedKeys, matchedNames: [] };
  }

  const legacyNorms = new Set(
    (Array.isArray(args.legacyDomainNames) ? args.legacyDomainNames : [])
      .map((s) =>
        String(s || "")
          .trim()
          .toLowerCase()
      )
      .filter((s) => s && !IGNORED_LEGACY_DOMAIN_STEMS.has(s))
  );
  if (legacyNorms.size > 0 && collections.length > 0) {
    const topCols = collections.filter((c) => c.top_level !== false);
    const pool = topCols.length > 0 ? topCols : collections;
    const matched = pool.filter((c) =>
      legacyNorms.has(
        String(c.name || "")
          .trim()
          .toLowerCase()
      )
    );
    const fallbackMatched =
      matched.length > 0
        ? matched
        : collections.filter((c) =>
            legacyNorms.has(
              String(c.name || "")
                .trim()
                .toLowerCase()
            )
          );
    if (fallbackMatched.length > 0) {
      return {
        mode: "matched_legacy",
        selectedKeys: fallbackMatched.map((c) => c.key),
        matchedNames: fallbackMatched.map((c) => c.name),
      };
    }
  }

  return { mode: "unselected", selectedKeys: [], matchedNames: [] };
}
