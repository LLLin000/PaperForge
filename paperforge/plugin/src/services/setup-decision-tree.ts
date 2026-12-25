/**
 * Deterministic Setup, Upgrade & Readiness Decision Tree.
 *
 * Single source of truth for the Control Center Hero Card so the user ALWAYS
 * sees exactly ONE unambiguous state, ONE plain-language reason, and ONE
 * primary next action — never contradictory banners fighting for attention.
 *
 * Strict priority order:
 *  0. engine_updating        — native daemon hot-swap or runtime install/update in progress
 *  1. engine_quarantined     — native binary vanished (antivirus quarantine)
 *  2. checking               — initial/active probe in flight
 *  3. engine_version_mismatch— runtime exists but version != plugin version
 *  4. engine_not_installed   — no managed Python runtime pointer on disk
 *  5. engine_probe_failed    — runtime exists & version matches, yet probe failed/unresponsive
 *  6. legacy_vault_upgrade   — engine ready & veteran vault detected, 1-click lossless cutover available
 *  7. zotero_not_configured  — engine ready, Zotero directory not yet connected
 *  8. library_sync_error     — engine & Zotero configured, sync blocked/failed
 *  9. ready                  — core engine + Zotero library healthy and ready
 */

import type { ProbeEnvelope } from "../constants";
import type { VaultUpgradePlanDto } from "../client";
import { t } from "../i18n";

export interface RuntimeVersionPointer {
  readonly paperforgeVersion: string;
  readonly pythonPath?: string;
  readonly environmentRoot?: string;
}

export type SetupDecisionId =
  | "engine_updating"
  | "engine_quarantined"
  | "legacy_vault_upgrade"
  | "legacy_vault_deferred"
  | "vault_healing"
  | "vault_heal_pending"
  | "checking"
  | "engine_not_installed"
  | "engine_version_mismatch"
  | "engine_probe_failed"
  | "zotero_not_configured"
  | "zotero_scope_required"
  | "library_syncing"
  | "library_sync_needed"
  | "library_sync_error"
  | "ready";

export type SetupDecisionActionKind =
  | "none"
  | "cancel_install"
  | "copy_quarantine_path"
  | "dismiss_quarantine"
  | "open_vault_upgrade"
  | "dismiss_vault_upgrade"
  | "start_setup_step1"
  | "update_engine"
  | "refresh_status"
  | "repair_engine"
  | "connect_zotero"
  | "retry_sync"
  | "resume_heal"
  | "open_library";

export interface SetupDecisionAction {
  kind: SetupDecisionActionKind;
  label: string;
}

export interface SetupDecisionProgress {
  current: number;
  total: number;
  detail?: string;
  elapsed?: string;
}

export interface SetupDecision {
  id: SetupDecisionId;
  badgeCls: "ready" | "checking" | "attention";
  badgeText: string;
  title: string;
  body: string;
  codeBlock?: string;
  progress?: SetupDecisionProgress;
  primaryAction?: SetupDecisionAction;
  secondaryAction?: SetupDecisionAction;
}

export interface SetupDecisionInput {
  daemonUpdating: boolean;
  runtimeUpdating: boolean;
  canCancelInstall: boolean;
  quarantinedBinDir: string | null;
  upgradePlan: VaultUpgradePlanDto | null;
  upgradeBannerDismissed: boolean;
  runtimePointer?: RuntimeVersionPointer | null;
  expectedVersion: string;
  minEngineVersion?: string;
  installationEnv: ProbeEnvelope;
  libraryEnv: ProbeEnvelope;
  isProbing: boolean;
  zoteroDataDir: string;
  zoteroDetectedPapers: number | null;
  zoteroScopeRequired?: boolean;
  lastAutoSyncError: string | null;
  paperCount: number | null;
  librarySyncing?: boolean;
  engineUpdateDetail?: string | null;
  syncDetail?: string | null;
  progressCurrent?: number;
  progressTotal?: number;
  progressElapsedText?: string | null;
  vaultHealing?: boolean;
  healDetail?: string | null;
  healPending?: boolean;
  heavyCutoverPending?: boolean;
  /** True when the in-flight engine install is a detached installer process:
   * the hero can only stop watching it, never cancel it. */
  installWatchOnly?: boolean;
  /** Papers with a readable local PDF (base snapshot), when available. */
  pdfReadableCount?: number | null;
  /** Imported papers without a local PDF (base snapshot), when available. */
  pdfMissingCount?: number | null;
  /** Explicit override when native Rust daemon + companion bins are ready without Python. */
  nativeEngineReady?: boolean;
}

const STAGE_ORDER: Record<string, number> = {
  a: -3,
  b: -2,
  rc: -1,
  "": 0,
};

export function normalizeSemverForCompare(
  raw: string | null | undefined
): string {
  return String(raw || "")
    .trim()
    .replace(/^[vV]/, "")
    .replace(/[-_.]?(?:rc)\.?(\d+)/i, "rc$1")
    .replace(/[-_.]?(?:beta|b)\.?(\d+)/i, "b$1")
    .replace(/[-_.]?(?:alpha|a)\.?(\d+)/i, "a$1")
    .toLowerCase();
}

export function parseReleaseTuple(
  version: string | null | undefined
): [number, number, number, number, number, number] | null {
  const norm = normalizeSemverForCompare(version);
  if (!norm) return null;
  const preMatch = /^(\d+(?:\.\d+)*)(a|b|rc)(\d+)(?:\.post(\d+))?$/.exec(norm);
  let nums: number[];
  let stage = 0;
  let stageNum = 0;
  let postNum = 0;
  if (preMatch) {
    nums = preMatch[1].split(".").map((n) => parseInt(n, 10));
    stage = STAGE_ORDER[preMatch[2]] ?? 0;
    stageNum = parseInt(preMatch[3], 10);
    postNum = preMatch[4] ? parseInt(preMatch[4], 10) : 0;
  } else {
    const finalMatch = /^(\d+(?:\.\d+)*)(?:\.post(\d+))?$/.exec(norm);
    if (!finalMatch) return null;
    nums = finalMatch[1].split(".").map((n) => parseInt(n, 10));
    postNum = finalMatch[2] ? parseInt(finalMatch[2], 10) : 0;
  }
  while (nums.length < 3) nums.push(0);
  return [nums[0], nums[1], nums[2], stage, stageNum, postNum];
}

export function compareReleaseVersions(
  a: string | null | undefined,
  b: string | null | undefined
): number | null {
  const ta = parseReleaseTuple(a);
  const tb = parseReleaseTuple(b);
  if (!ta || !tb) return null;
  for (let i = 0; i < 6; i++) {
    if (ta[i] !== tb[i]) return ta[i] < tb[i] ? -1 : 1;
  }
  return 0;
}

/**
 * Evaluate runtime compatibility matching `paperforge/core/versioning.py`:
 * when `minEngineVersion` is provided, any runtime >= `minEngineVersion` is
 * compatible (so UI-only patch bumps do not force unnecessary backend updates);
 * otherwise falls back to exact normalized equality against `expectedVersion`.
 */
export function isEngineVersionCompatible(
  coreVersion: string | null | undefined,
  expectedVersion: string | null | undefined,
  minEngineVersion?: string | null
): boolean {
  const core = normalizeSemverForCompare(coreVersion);
  if (!core) return false;
  const minEng = normalizeSemverForCompare(minEngineVersion);
  if (minEng) {
    const cmp = compareReleaseVersions(core, minEng);
    if (cmp !== null) return cmp >= 0;
    return core === minEng;
  }
  const exp = normalizeSemverForCompare(expectedVersion);
  if (exp) return core === exp;
  return true;
}

export function resolveSetupDecision(input: SetupDecisionInput): SetupDecision {
  // 0. Active hot-swap / engine install / update — suppress transient probe/sync noise
  if (input.daemonUpdating || input.runtimeUpdating) {
    const detail = input.engineUpdateDetail?.trim();
    const cur =
      typeof input.progressCurrent === "number" ? input.progressCurrent : 0;
    const tot =
      typeof input.progressTotal === "number" && input.progressTotal > 0
        ? input.progressTotal
        : 5;
    return {
      id: "engine_updating",
      badgeCls: "checking",
      badgeText: t("dt_badge_updating"),
      title: input.daemonUpdating
        ? t("dt_engine_hotswap_title")
        : t("dt_engine_updating_title"),
      body: detail
        ? `${detail} — ${t("dt_engine_updating_body")}`
        : t("dt_engine_updating_body"),
      progress: {
        current: cur,
        total: tot,
        detail: detail || t("activity_runtime_updating"),
        elapsed: input.progressElapsedText || undefined,
      },
      primaryAction: input.canCancelInstall
        ? {
            kind: "cancel_install",
            // Same semantics as the installation detail page: a detached
            // installer can only be stopped watching, never cancelled.
            label: input.installWatchOnly
              ? t("runtime_stop_watching_btn")
              : t("runtime_cancel_install_btn"),
          }
        : undefined,
    };
  }

  // 1. Antivirus quarantine of native accelerator binary
  if (input.quarantinedBinDir) {
    return {
      id: "engine_quarantined",
      badgeCls: "attention",
      badgeText: t("cc_badge_attention"),
      title: t("main_defender_banner_title"),
      body: t("main_defender_banner_desc"),
      codeBlock: input.quarantinedBinDir,
      primaryAction: {
        kind: "copy_quarantine_path",
        label: t("main_defender_copy_path"),
      },
      secondaryAction: {
        kind: "dismiss_quarantine",
        label: t("base_missing_pdf_dismiss"),
      },
    };
  }

  const instState = input.installationEnv.user_state;
  const libState = input.libraryEnv.user_state;

  // 2. Active checking state
  if (
    instState === "checking" ||
    libState === "checking" ||
    (input.isProbing && input.installationEnv.capability_state === "unknown")
  ) {
    return {
      id: "checking",
      badgeCls: "checking",
      badgeText: t("cc_badge_checking"),
      title: t("cc_summary_checking"),
      body: t("cc_summary_checking_body"),
    };
  }

  const ptr = input.nativeEngineReady === true ? null : input.runtimePointer;
  const versionCompatible = ptr
    ? isEngineVersionCompatible(
        ptr.paperforgeVersion,
        input.expectedVersion,
        input.minEngineVersion
      )
    : true;
  const versionMismatch =
    Boolean(ptr && !versionCompatible) ||
    input.installationEnv.reason?.code === "version_mismatch";
  const needsVaultUpgrade =
    input.upgradePlan?.provenance?.needs_upgrade === true;
  const manifestState = input.upgradePlan?.manifest_state;
  const heavyCutoverPending =
    input.heavyCutoverPending === true ||
    (manifestState &&
      typeof manifestState === "object" &&
      "heavy_cutover_pending" in manifestState &&
      manifestState.heavy_cutover_pending === true);
  const healPendingState =
    input.healPending === true || manifestState?.heal_pending === true;

  // 3. Engine version mismatch (ensure compute engine is aligned before any vault migration)
  if (versionMismatch && ptr) {
    const body = needsVaultUpgrade
      ? `${t("dt_version_mismatch_body")} ${t("dt_legacy_after_engine_hint")}`
      : t("dt_version_mismatch_body");
    return {
      id: "engine_version_mismatch",
      badgeCls: "attention",
      badgeText: t("dt_badge_update_needed"),
      title: t("dt_version_mismatch_title")
        .replace("{expected}", input.expectedVersion || "?")
        .replace("{current}", ptr.paperforgeVersion || "?"),
      body,
      primaryAction: {
        kind: "update_engine",
        label: t("dt_btn_update_engine"),
      },
    };
  }

  // 4. Engine not installed at all (brand-new user or legacy user before new runtime install)
  if (!ptr && input.nativeEngineReady !== true) {
    const body = needsVaultUpgrade
      ? `${t("dt_step1_body")} ${t("dt_legacy_after_engine_hint")}`
      : t("dt_step1_body");
    return {
      id: "engine_not_installed",
      badgeCls: "attention",
      badgeText: t("dt_badge_step1"),
      title: t("dt_step1_title"),
      body,
      primaryAction: {
        kind: "start_setup_step1",
        label: t("dt_btn_install_engine"),
      },
    };
  }

  // 5. Engine IS installed on disk, but probe failed / unresponsive — NEVER lie and say "install step 1"!
  if (
    instState !== "ready" &&
    (ptr ||
      (input.nativeEngineReady === true &&
        (instState === "detection_failed" || instState === "setup_required")))
  ) {
    return {
      id: "engine_probe_failed",
      badgeCls: "attention",
      badgeText: t("dt_badge_check_failed"),
      title: t("dt_probe_failed_title").replace(
        "{version}",
        ptr?.paperforgeVersion || input.expectedVersion || "?"
      ),
      body: t("dt_probe_failed_body"),
      primaryAction: {
        kind: "refresh_status",
        label: t("cc_refresh_btn"),
      },
      secondaryAction: {
        kind: "repair_engine",
        label: t("dt_btn_repair_engine"),
      },
    };
  }

  // 6. Veteran vault lossless directory upgrade (compute engine is ready, cutover runs cleanly)
  if (needsVaultUpgrade && !input.upgradeBannerDismissed) {
    if (heavyCutoverPending) {
      return {
        id: "legacy_vault_upgrade",
        badgeCls: "attention",
        badgeText: t("dt_badge_upgrade"),
        title: t("dt_heavy_cutover_title"),
        body: t("dt_heavy_cutover_body"),
        primaryAction: {
          kind: "open_vault_upgrade",
          label: t("upgrade_banner_open"),
        },
        secondaryAction: {
          kind: "dismiss_vault_upgrade",
          label: t("upgrade_btn_defer"),
        },
      };
    }
    return {
      id: "legacy_vault_upgrade",
      badgeCls: "attention",
      badgeText: t("dt_badge_upgrade"),
      title: t("upgrade_banner_title"),
      body: t("upgrade_banner_desc"),
      primaryAction: {
        kind: "open_vault_upgrade",
        label: t("upgrade_banner_open"),
      },
      secondaryAction: {
        kind: "dismiss_vault_upgrade",
        label: t("upgrade_btn_defer"),
      },
    };
  }

  // 6-heavy. Basic cutover done, heavy dirs still pending — even if the banner
  // was dismissed or provenance flips to needs_upgrade=false, never say "ready".
  if (heavyCutoverPending) {
    // The user deferred the final folder move for this session: say so
    // plainly — notes stay readable, sync is paused — with a resume entry,
    // instead of re-showing the same upgrade prompt minus its defer button.
    if (input.upgradeBannerDismissed) {
      return {
        id: "legacy_vault_deferred",
        badgeCls: "checking",
        badgeText: t("dt_badge_compat_mode"),
        title: t("dt_heavy_deferred_title"),
        body: t("dt_heavy_deferred_body"),
        primaryAction: {
          kind: "open_vault_upgrade",
          label: t("upgrade_banner_open"),
        },
      };
    }
    return {
      id: "legacy_vault_upgrade",
      badgeCls: "attention",
      badgeText: t("dt_badge_upgrade"),
      title: t("dt_heavy_cutover_title"),
      body: t("dt_heavy_cutover_body"),
      primaryAction: {
        kind: "open_vault_upgrade",
        label: t("upgrade_banner_open"),
      },
    };
  }

  // 6b. Veteran vault upgrade deferred for this session — stay in calm compat read mode,
  // never falsely advertise "ready" or "sync now" while auto-sync remains paused.
  if (needsVaultUpgrade) {
    return {
      id: "legacy_vault_deferred",
      badgeCls: "checking",
      badgeText: t("dt_badge_compat_mode"),
      title: t("dt_legacy_deferred_title"),
      body: t("dt_legacy_deferred_body"),
      primaryAction: {
        kind: "open_vault_upgrade",
        label: t("upgrade_banner_open"),
      },
    };
  }
  // 6c. Background library organization (upgrade.heal) running or stalled —
  // must precede Zotero/sync/ready so the Hero never claims Ready while
  // sync is paused waiting for heal.
  if (input.vaultHealing === true) {
    const healDetail = input.healDetail?.trim();
    return {
      id: "vault_healing",
      badgeCls: "checking",
      badgeText: t("dt_badge_healing"),
      title: t("dt_vault_healing_title"),
      body: t("dt_vault_healing_body"),
      progress: {
        current:
          typeof input.progressCurrent === "number" ? input.progressCurrent : 0,
        total:
          typeof input.progressTotal === "number" && input.progressTotal > 0
            ? input.progressTotal
            : 5,
        detail: healDetail || t("daemon_job_kind_upgrade_heal"),
        elapsed: input.progressElapsedText || undefined,
      },
    };
  }
  if (healPendingState) {
    return {
      id: "vault_heal_pending",
      badgeCls: "attention",
      badgeText: t("dt_badge_heal_paused"),
      title: t("dt_heal_pending_title"),
      body: t("dt_heal_pending_body"),
      primaryAction: {
        kind: "resume_heal",
        label: t("dt_btn_resume_heal"),
      },
    };
  }

  // 7. Engine ready, Zotero not configured yet (trust backend authority over stale settings)
  const hasZoteroDir = Boolean(input.zoteroDataDir.trim());
  const backendReportsZoteroMissing =
    input.libraryEnv.reason?.code === "library.zotero_missing" ||
    input.libraryEnv.capability_state === "missing_input" ||
    libState === "setup_required";
  if (libState !== "ready" && (!hasZoteroDir || backendReportsZoteroMissing)) {
    const body =
      typeof input.zoteroDetectedPapers === "number" &&
      input.zoteroDetectedPapers > 0
        ? t("dt_step2_body_detected").replace(
            "{count}",
            String(input.zoteroDetectedPapers)
          )
        : t("dt_step2_body");
    return {
      id: "zotero_not_configured",
      badgeCls: "attention",
      badgeText: t("dt_badge_step2"),
      title: t("dt_step2_title"),
      body,
      primaryAction: {
        kind: "connect_zotero",
        label: t("dt_btn_connect_zotero"),
      },
    };
  }

  // 7b. Zotero directory connected, but user has not yet chosen which folders to import.
  // Only show Step 2 folder selection for initial unindexed / scope-required states —
  // never hijack an already-synced stale library (`library.index_stale`) or any sync/probe
  // error (`lastAutoSyncError`, `library.sync_failed`, or `severity === "error"`).
  const libReasonCode = input.libraryEnv.reason?.code ?? "";
  const isScopeSelectionEligible =
    libReasonCode === "" ||
    libReasonCode === "library.index_missing" ||
    libReasonCode === "library.scope_required" ||
    libReasonCode === "library.zotero_scope_required";
  if (
    libState !== "ready" &&
    hasZoteroDir &&
    !backendReportsZoteroMissing &&
    !input.lastAutoSyncError &&
    input.libraryEnv.severity !== "error" &&
    isScopeSelectionEligible &&
    input.zoteroScopeRequired === true
  ) {
    return {
      id: "zotero_scope_required",
      badgeCls: "attention",
      badgeText: t("dt_badge_step2"),
      title: t("dt_zotero_scope_title"),
      body: t("dt_zotero_scope_body"),
      primaryAction: {
        kind: "connect_zotero",
        label: t("dt_btn_choose_folders"),
      },
    };
  }

  // 7.5 Library sync currently running
  if (input.librarySyncing) {
    const detail = input.syncDetail?.trim();
    const cur =
      typeof input.progressCurrent === "number" ? input.progressCurrent : 0;
    const tot =
      typeof input.progressTotal === "number" && input.progressTotal > 0
        ? input.progressTotal
        : 5;
    return {
      id: "library_syncing",
      badgeCls: "checking",
      badgeText: t("dt_badge_syncing"),
      title: t("dt_library_syncing_title"),
      body: t("dt_library_syncing_body"),
      progress: {
        current: cur,
        total: tot,
        detail: detail || t("phase_sync_starting"),
        elapsed: input.progressElapsedText || undefined,
      },
    };
  }

  // 8. Normal stale index waiting for sync (no actual sync failure recorded)
  if (
    !input.lastAutoSyncError &&
    input.libraryEnv.reason?.code === "library.index_stale"
  ) {
    const body =
      typeof input.paperCount === "number" && input.paperCount > 0
        ? t("dt_library_stale_body_count").replace(
            "{count}",
            String(input.paperCount)
          )
        : t("dt_library_stale_body");
    return {
      id: "library_sync_needed",
      badgeCls: "attention",
      badgeText: t("dt_badge_sync_needed"),
      title: t("dt_library_stale_title"),
      body,
      primaryAction: {
        kind: "retry_sync",
        label: t("dt_btn_sync_now"),
      },
      secondaryAction: {
        kind: "connect_zotero",
        label: t("dt_btn_check_zotero"),
      },
    };
  }

  // 8b. Engine & Zotero configured, but sync failed or library probe not ready
  if (libState !== "ready" || input.lastAutoSyncError) {
    const detail =
      input.lastAutoSyncError ||
      input.libraryEnv.reason?.text ||
      t("cc_summary_connect_library_body");
    return {
      id: "library_sync_error",
      badgeCls: "attention",
      badgeText: t("dt_badge_sync_paused"),
      title: t("main_autosync_failed_title"),
      body: detail,
      primaryAction: {
        kind: "retry_sync",
        label: t("main_autosync_retry"),
      },
      secondaryAction: {
        kind: "connect_zotero",
        label: t("dt_btn_check_zotero"),
      },
    };
  }

  // 9. Ready — engine available AND library synced. Say exactly what is
  // true: imported counts (and readable-PDF counts, where the snapshot has
  // them), and offer the read action instead of a blanket "ready".
  const imported =
    typeof input.paperCount === "number" ? input.paperCount : null;
  const pdfReadable =
    typeof input.pdfReadableCount === "number" ? input.pdfReadableCount : null;
  const pdfMissing =
    typeof input.pdfMissingCount === "number" ? input.pdfMissingCount : null;
  if (imported !== null && imported > 0) {
    const body =
      pdfReadable !== null && pdfMissing !== null
        ? t("dt_ready_body_counts")
            .replace("{imported}", String(imported))
            .replace("{pdf}", String(pdfReadable))
            .replace("{missing}", String(pdfMissing))
        : t("dt_ready_body");
    return {
      id: "ready",
      badgeCls: "ready",
      badgeText: t("cc_badge_ready"),
      title: t("dt_ready_imported_title").replace("{count}", String(imported)),
      body,
      primaryAction: {
        kind: "open_library",
        label: t("dt_btn_open_library"),
      },
    };
  }
  if (imported === 0) {
    return {
      id: "ready",
      badgeCls: "ready",
      badgeText: t("cc_badge_ready"),
      title: t("dt_ready_empty_title"),
      body: t("dt_ready_empty_body"),
    };
  }
  return {
    id: "ready",
    badgeCls: "ready",
    badgeText: t("cc_badge_ready"),
    title: t("dt_ready_engine_title"),
    body: t("dt_ready_body"),
  };
}
