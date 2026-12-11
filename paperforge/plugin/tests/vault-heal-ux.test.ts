import { beforeEach, describe, expect, it } from "vitest";
import { setLanguage } from "../src/i18n";
import {
  classifyVaultUpgradeSyncError,
  formatLiveTaskPhase,
} from "../src/services/feedback";
import { resolveSetupDecision } from "../src/services/setup-decision-tree";
import { createUnknownEnvelope } from "../src/constants";

const readyInst = {
  ...createUnknownEnvelope("installation"),
  user_state: "ready" as const,
  capability_state: "ready" as const,
};
const readyLib = {
  ...createUnknownEnvelope("library"),
  user_state: "ready" as const,
  capability_state: "ready" as const,
  details: { paper_count: 42 },
};

function makePlan(overrides: Record<string, unknown> = {}) {
  return {
    vault: "/v",
    provenance: {
      state: "veteran_legacy",
      needs_upgrade: true,
      confidence: "high",
      signals: ["legacy_engine_dir:System/PaperForge"],
    },
    census: {},
    manifest: null,
    rollback_available: false,
    category_a_auto: [],
    category_b_reconfig: [],
    category_c_tamper: [],
    cleanup_candidates: [],
    summary: {
      auto_count: 1,
      reconfig_critical_count: 0,
      reconfig_minor_count: 0,
      tamper_count: 0,
      cleanup_candidate_count: 0,
      ocr_atoms: {
        total: 0,
        current: 0,
        rebuild_derived_local: 0,
        backfill_from_result_json: 0,
        re_ocr_needed: 0,
      },
    },
    ...overrides,
  } as never;
}

const base = {
  daemonUpdating: false,
  runtimeUpdating: false,
  canCancelInstall: false,
  quarantinedBinDir: null,
  upgradePlan: null,
  upgradeBannerDismissed: false,
  runtimePointer: {
    schemaVersion: 1,
    pythonPath: "/opt/pf/python",
    paperforgeVersion: "2.0.4",
  },
  expectedVersion: "2.0.4",
  installationEnv: readyInst,
  libraryEnv: readyLib,
  isProbing: false,
  zoteroDataDir: "/home/u/Zotero",
  zoteroDetectedPapers: 42,
  lastAutoSyncError: null,
  paperCount: 42,
};

describe("vault heal / heavy-cutover decision tree", () => {
  beforeEach(() => {
    setLanguage({} as never, "en");
  });

  it("shows dedicated heavy-cutover copy when heavyCutoverPending is set", () => {
    const d = resolveSetupDecision({
      ...base,
      upgradePlan: makePlan(),
      heavyCutoverPending: true,
    });
    expect(d.id).toBe("legacy_vault_upgrade");
    expect(d.title).toContain("final step");
    expect(d.body).toContain("OCR");
    expect(d.body).toContain("resume syncing");
    expect(d.primaryAction?.kind).toBe("open_vault_upgrade");
  });

  it("reads heavy_cutover_pending from manifest_state even when needs_upgrade is false", () => {
    const plan = makePlan({
      provenance: {
        state: "veteran_legacy",
        needs_upgrade: false,
        confidence: "high",
        signals: [],
      },
      manifest_state: { heavy_cutover_pending: true },
    });
    const d = resolveSetupDecision({ ...base, upgradePlan: plan });
    expect(d.id).toBe("legacy_vault_upgrade");
    expect(d.title).toContain("final step");
  });

  it("vault_healing takes precedence over ready and carries live progress", () => {
    const d = resolveSetupDecision({
      ...base,
      vaultHealing: true,
      healDetail: "Step 2/5: Restoring existing OCR results… (320/977)",
      progressCurrent: 2,
      progressTotal: 5,
      progressElapsedText: "Running for 12s in background",
    });
    expect(d.id).toBe("vault_healing");
    expect(d.badgeCls).toBe("checking");
    expect(d.progress?.current).toBe(2);
    expect(d.progress?.total).toBe(5);
    expect(d.progress?.detail).toContain("320/977");
    expect(d.progress?.elapsed).toContain("12s");
    expect(d.body).toContain("already readable");
  });

  it("vault_heal_pending offers resume_heal CTA and blocks ready", () => {
    const d = resolveSetupDecision({ ...base, healPending: true });
    expect(d.id).toBe("vault_heal_pending");
    expect(d.badgeCls).toBe("attention");
    expect(d.primaryAction?.kind).toBe("resume_heal");
    expect(d.primaryAction?.label.length).toBeGreaterThan(0);
    expect(d.body).toContain("waiting");
  });

  it("reads heal_pending from manifest_state", () => {
    const plan = makePlan({
      provenance: {
        state: "standard_current",
        needs_upgrade: false,
        confidence: "high",
        signals: [],
      },
      manifest_state: { heal_pending: true },
    });
    const d = resolveSetupDecision({ ...base, upgradePlan: plan });
    expect(d.id).toBe("vault_heal_pending");
    expect(d.primaryAction?.kind).toBe("resume_heal");
  });
});

describe("formatLiveTaskPhase upgrade.heal", () => {
  beforeEach(() => {
    setLanguage({} as never, "en");
  });

  it("maps all five backend phases", () => {
    expect(formatLiveTaskPhase("upgrade.heal", "scan_library")).toContain(
      "1/5"
    );
    expect(formatLiveTaskPhase("upgrade.heal", "backfill_ocr")).toContain(
      "2/5"
    );
    expect(
      formatLiveTaskPhase("upgrade.heal", "normalize_workspaces")
    ).toContain("3/5");
    expect(formatLiveTaskPhase("upgrade.heal", "reconcile_index")).toContain(
      "4/5"
    );
    expect(formatLiveTaskPhase("upgrade.heal", "verify_vault")).toContain(
      "5/5"
    );
  });

  it("appends compact count detail and falls back to current/total", () => {
    const withDetail = formatLiveTaskPhase(
      "upgrade.heal",
      "backfill_ocr",
      320,
      977,
      "320/977"
    );
    expect(withDetail).toContain("(320/977)");
    const unknown = formatLiveTaskPhase("upgrade.heal", "mystery", 2, 5, null);
    expect(unknown).toContain("(2/5)");
  });
});

describe("classifyVaultUpgradeSyncError", () => {
  it("detects upgrade_required by code and by message", () => {
    expect(classifyVaultUpgradeSyncError("vault.upgrade_required", "")).toBe(
      "upgrade_required"
    );
    expect(classifyVaultUpgradeSyncError("VAULT_UPGRADE_REQUIRED", "")).toBe(
      "upgrade_required"
    );
    expect(
      classifyVaultUpgradeSyncError(
        null,
        "Vault requires upgrade before syncing. Run paperforge upgrade --apply"
      )
    ).toBe("upgrade_required");
  });

  it("detects healing_in_progress by code and by message", () => {
    expect(classifyVaultUpgradeSyncError("vault.healing_in_progress", "")).toBe(
      "healing_pending"
    );
    expect(
      classifyVaultUpgradeSyncError(
        null,
        "background healing is still pending; run upgrade --heal"
      )
    ).toBe("healing_pending");
    expect(classifyVaultUpgradeSyncError("SYNC_FAILED", "boom")).toBeNull();
  });
});
