import { describe, expect, it } from "vitest";
import {
  LARGE_LIBRARY_FOLDER_GUARD_THRESHOLD,
  collectLegacyDomainNames,
  computeVeteranZoteroPreselection,
  evaluateZoteroConfigReadback,
  evaluateZoteroImportScope,
  normalizeZoteroScopeSelection,
  parseZoteroScopeStoredValue,
  zoteroScopeSelectionsEqual,
  type ZoteroCollectionCandidate,
} from "../src/services/zotero-import-scope";

const SAMPLE_COLS: ZoteroCollectionCandidate[] = [
  { key: "COL_A", name: "Rotator Cuff", item_count: 85, top_level: true },
  { key: "COL_B", name: "Cartilage Repair", item_count: 140, top_level: true },
  { key: "COL_C", name: "Archive", item_count: 420, top_level: true },
];

describe("evaluateZoteroImportScope (Folder-First Import Guardrail)", () => {
  it("requires explicit folder choice on small libraries (<= 200 papers) when collections exist and nothing is selected", () => {
    const res = evaluateZoteroImportScope({
      totalPapers: LARGE_LIBRARY_FOLDER_GUARD_THRESHOLD,
      collections: SAMPLE_COLS,
      selected: [],
    });
    expect(res.isLargeLibrary).toBe(false);
    expect(res.requiresFolderChoice).toBe(true);
    expect(res.explicitAll).toBe(false);
    expect(res.estimatedPapers).toBe(200);
  });

  it("allows import on small libraries when collections exist and at least one folder is picked", () => {
    const res = evaluateZoteroImportScope({
      totalPapers: 85,
      collections: SAMPLE_COLS,
      selected: ["COL_A"],
    });
    expect(res.isLargeLibrary).toBe(false);
    expect(res.requiresFolderChoice).toBe(false);
    expect(res.selectedKeys).toEqual(["COL_A"]);
    expect(res.estimatedPapers).toBe(85);
  });

  it("allows import on large libraries with 0 collections", () => {
    const res = evaluateZoteroImportScope({
      totalPapers: 1200,
      collections: [],
      selected: [],
    });
    expect(res.isLargeLibrary).toBe(true);
    expect(res.requiresFolderChoice).toBe(false);
    expect(res.estimatedPapers).toBe(1200);
  });

  it("requires explicit folder choice on large libraries (> 200 papers) when nothing is selected", () => {
    const res = evaluateZoteroImportScope({
      totalPapers: 1358,
      collections: SAMPLE_COLS,
      selected: [],
    });
    expect(res.isLargeLibrary).toBe(true);
    expect(res.requiresFolderChoice).toBe(true);
    expect(res.selectedKeys).toEqual([]);
    expect(res.explicitAll).toBe(false);
  });

  it("unlocks large-library import and estimates selected paper count when specific folders are picked", () => {
    const res = evaluateZoteroImportScope({
      totalPapers: 1358,
      collections: SAMPLE_COLS,
      selected: ["COL_A", "COL_B", "UNKNOWN_STALE"],
    });
    expect(res.requiresFolderChoice).toBe(false);
    expect(res.selectedKeys).toEqual(["COL_A", "COL_B"]);
    expect(res.estimatedPapers).toBe(225);
  });

  it("unlocks whole-library import when explicit wildcard '*' is chosen", () => {
    const res = evaluateZoteroImportScope({
      totalPapers: 1358,
      collections: SAMPLE_COLS,
      selected: ["*"],
    });
    expect(res.requiresFolderChoice).toBe(false);
    expect(res.explicitAll).toBe(true);
    expect(res.selectedKeys).toEqual([]);
    expect(res.estimatedPapers).toBe(1358);
  });

  it("caps estimatedPapers at totalPapers when overlapping collections sum higher than totalPapers", () => {
    const res = evaluateZoteroImportScope({
      totalPapers: 120,
      collections: SAMPLE_COLS,
      selected: ["COL_A", "COL_B"],
    });
    expect(res.requiresFolderChoice).toBe(false);
    expect(res.selectedKeys).toEqual(["COL_A", "COL_B"]);
    expect(res.estimatedPapers).toBe(120);
  });
});

describe("Veteran Zotero BBT → SQLite Preselection Helpers", () => {
  it("collectLegacyDomainNames distinguishes manual BBT exports from sqlite-managed slices and ignores Unfiled", () => {
    const res = collectLegacyDomainNames({
      exportFiles: [
        { stem: "Rotator Cuff", managedBySqlite: false },
        { stem: "Unfiled", managedBySqlite: true },
      ],
      literatureFolders: ["Rotator Cuff", "Cartilage Repair", "ai", ".tmp"],
    });
    expect(res.hasManualBbtExports).toBe(true);
    expect(res.legacyDomainNames).toEqual(["Rotator Cuff", "Cartilage Repair"]);
  });

  it("preserves explicit wildcard or valid selected keys first", () => {
    expect(
      computeVeteranZoteroPreselection({
        collections: SAMPLE_COLS,
        existingSelected: ["*"],
        legacyDomainNames: ["Rotator Cuff"],
      })
    ).toEqual({ mode: "preserved", selectedKeys: ["*"], matchedNames: [] });

    expect(
      computeVeteranZoteroPreselection({
        collections: SAMPLE_COLS,
        existingSelected: ["COL_C", "GONE"],
        legacyDomainNames: ["Rotator Cuff"],
      })
    ).toEqual({ mode: "preserved", selectedKeys: ["COL_C"], matchedNames: [] });
  });

  it("matches legacy BBT domain names case-insensitively and leaves new Zotero folders unchecked", () => {
    const res = computeVeteranZoteroPreselection({
      collections: SAMPLE_COLS,
      existingSelected: [],
      legacyDomainNames: ["rotator cuff", "Unrelated"],
    });
    expect(res.mode).toBe("matched_legacy");
    expect(res.selectedKeys).toEqual(["COL_A"]);
    expect(res.matchedNames).toEqual(["Rotator Cuff"]);
  });

  it("preserves a saved specific selection verbatim while detection is unknown", () => {
    const res = computeVeteranZoteroPreselection({
      collections: [],
      existingSelected: ["COL_OLD"],
      legacyDomainNames: ["Rotator Cuff"],
      collectionsKnown: false,
    });
    expect(res.mode).toBe("preserved");
    expect(res.selectedKeys).toEqual(["COL_OLD"]);
  });

  it("falls back to unselected when no legacy topics match any collection", () => {
    const res = computeVeteranZoteroPreselection({
      collections: SAMPLE_COLS,
      existingSelected: [],
      legacyDomainNames: ["Nonexistent"],
    });
    expect(res).toEqual({
      mode: "unselected",
      selectedKeys: [],
      matchedNames: [],
    });
  });
});

describe("evaluateZoteroImportScope detection-state matrix (audit 02)", () => {
  it("unknown detection with no selection requires a choice and never derives all", () => {
    const res = evaluateZoteroImportScope({
      totalPapers: 500,
      collections: [],
      selected: [],
      collectionsKnown: false,
    });
    expect(res.collectionsKnown).toBe(false);
    expect(res.requiresFolderChoice).toBe(true);
    expect(res.canSync).toBe(false);
    expect(res.explicitAll).toBe(false);
    expect(res.selectedKeys).toEqual([]);
  });

  it("unknown detection retains a saved specific selection verbatim", () => {
    const res = evaluateZoteroImportScope({
      totalPapers: 500,
      collections: [],
      selected: ["COL_OLD_A", "COL_OLD_B"],
      collectionsKnown: false,
    });
    expect(res.retainedUnknownKeys).toEqual(["COL_OLD_A", "COL_OLD_B"]);
    expect(res.selectedKeys).toEqual(["COL_OLD_A", "COL_OLD_B"]);
    expect(res.staleKeys).toEqual([]);
    expect(res.requiresFolderChoice).toBe(false);
    expect(res.explicitAll).toBe(false);
  });

  it("unknown detection keeps confirmed keys and retains unverifiable keys", () => {
    const res = evaluateZoteroImportScope({
      totalPapers: 500,
      collections: SAMPLE_COLS,
      selected: ["COL_A", "COL_OLD"],
      collectionsKnown: false,
    });
    expect(res.selectedKeys).toEqual(["COL_A", "COL_OLD"]);
    expect(res.retainedUnknownKeys).toEqual(["COL_OLD"]);
    expect(res.requiresFolderChoice).toBe(false);
  });

  it("explicit wildcard stays explicit under unknown detection", () => {
    const res = evaluateZoteroImportScope({
      totalPapers: 500,
      collections: [],
      selected: ["*"],
      collectionsKnown: false,
    });
    expect(res.explicitAll).toBe(true);
    expect(res.requiresFolderChoice).toBe(false);
  });

  it("known list with only stale saved keys requires a fresh choice", () => {
    const res = evaluateZoteroImportScope({
      totalPapers: 500,
      collections: SAMPLE_COLS,
      selected: ["GONE_1"],
    });
    expect(res.staleKeys).toEqual(["GONE_1"]);
    expect(res.selectedKeys).toEqual([]);
    expect(res.requiresFolderChoice).toBe(true);
  });

  it("known empty collection list with stale saved keys does not fall back to all", () => {
    const res = evaluateZoteroImportScope({
      totalPapers: 0,
      collections: [],
      selected: ["GONE_1"],
      collectionsKnown: true,
    });
    expect(res.requiresFolderChoice).toBe(true);
    expect(res.explicitAll).toBe(false);
  });

  it("known empty collection list with no saved keys may sync (confirmed empty library)", () => {
    const res = evaluateZoteroImportScope({
      totalPapers: 0,
      collections: [],
      selected: [],
      collectionsKnown: true,
    });
    expect(res.requiresFolderChoice).toBe(false);
    expect(res.canSync).toBe(true);
  });
});

describe("Zotero scope normalization, parsing, and config readback", () => {
  it("normalizes selections and compares order-insensitively with wildcard collapse", () => {
    expect(normalizeZoteroScopeSelection([" A ", "A", "", "B"])).toEqual([
      "A",
      "B",
    ]);
    expect(normalizeZoteroScopeSelection(["A", "*"])).toEqual(["*"]);
    expect(zoteroScopeSelectionsEqual(["A", "B"], ["B", "A"])).toBe(true);
    expect(zoteroScopeSelectionsEqual(["A", "*"], ["*"])).toBe(true);
    expect(zoteroScopeSelectionsEqual(["A"], ["A", "B"])).toBe(false);
  });

  it("parses backend stored scope values like the sync authority", () => {
    expect(parseZoteroScopeStoredValue('["A","B"]')).toEqual(["A", "B"]);
    expect(parseZoteroScopeStoredValue("A,B")).toEqual(["A", "B"]);
    expect(parseZoteroScopeStoredValue(["A"])).toEqual(["A"]);
    expect(parseZoteroScopeStoredValue("")).toEqual([]);
    expect(parseZoteroScopeStoredValue(null)).toEqual([]);
    expect(parseZoteroScopeStoredValue("[not json")).toBeNull();
  });

  it("readback passes when effective source and scope match (scope order-free)", () => {
    const res = evaluateZoteroConfigReadback(
      [
        { key: "zotero_source_mode", value: "sqlite", stored_value: "sqlite" },
        {
          key: "zotero_selected_collections",
          value: '["COL_B","COL_A"]',
          stored_value: '["COL_B","COL_A"]',
        },
      ],
      [
        { key: "zotero_source_mode", value: "sqlite", necessary: true },
        {
          key: "zotero_selected_collections",
          value: '["COL_A","COL_B"]',
          necessary: true,
        },
      ]
    );
    expect(res.ok).toBe(true);
    expect(res.mismatches).toEqual([]);
  });

  it("readback fails closed on absent necessary fields but skips absent unnecessary ones", () => {
    const res = evaluateZoteroConfigReadback(
      [],
      [
        { key: "zotero_source_mode", value: "sqlite", necessary: true },
        { key: "domain_mode", value: "per_collection", necessary: false },
      ]
    );
    expect(res.ok).toBe(false);
    expect(res.mismatches.map((m) => m.key)).toEqual(["zotero_source_mode"]);
  });

  it("readback fails on scope mismatch and on environment override divergence", () => {
    const res = evaluateZoteroConfigReadback(
      [
        {
          key: "zotero_selected_collections",
          value: '["OTHER"]',
          stored_value: '["COL_A"]',
          source: "environment",
          environment: "PAPERFORGE_ZOTERO_COLLECTIONS",
        },
      ],
      [
        {
          key: "zotero_selected_collections",
          value: '["COL_A"]',
          necessary: true,
        },
      ]
    );
    expect(res.ok).toBe(false);
    expect(res.mismatches[0]?.key).toBe("zotero_selected_collections");
    expect(res.mismatches[0]?.reason).toContain("environment override");
  });
});
