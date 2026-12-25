/**
 * Unified UX Feedback Hierarchy, Daemon Notice Deduplication & i18n Parity Tests.
 */
import * as fs from "fs";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { I18N_DICTIONARIES, setLanguage, t } from "../src/i18n";
import {
  extractConciseErrorLine,
  formatDaemonNotice,
  formatElapsedDuration,
  formatHumanError,
  formatLiveTaskPhase,
} from "../src/services/feedback";

describe("i18n dictionary parity & zero-leak guards", () => {
  it("keeps EN and ZH dictionaries at 100% key parity", () => {
    const enKeys = Object.keys(I18N_DICTIONARIES.en).sort();
    const zhKeys = Object.keys(I18N_DICTIONARIES.zh).sort();
    const onlyEn = enKeys.filter((k) => !(k in I18N_DICTIONARIES.zh));
    const onlyZh = zhKeys.filter((k) => !(k in I18N_DICTIONARIES.en));
    expect(onlyEn).toEqual([]);
    expect(onlyZh).toEqual([]);
    expect(enKeys.length).toBeGreaterThan(1300);
  });

  it("PF-UI-008: keeps identical {placeholder} sets across EN and ZH for every i18n key", () => {
    const extractPlaceholders = (str: string) =>
      [...new Set(str.match(/\{[a-zA-Z0-9_]+\}/g) ?? [])].sort();
    const mismatches: Array<{ key: string; en: string[]; zh: string[] }> = [];
    for (const key of Object.keys(I18N_DICTIONARIES.en)) {
      const enPh = extractPlaceholders(I18N_DICTIONARIES.en[key]);
      const zhPh = extractPlaceholders(I18N_DICTIONARIES.zh[key]);
      if (JSON.stringify(enPh) !== JSON.stringify(zhPh)) {
        mismatches.push({ key, en: enPh, zh: zhPh });
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("ensures Rust daemon production code emits zero hardcoded Chinese strings", () => {
    const rustDir = path.resolve(
      __dirname,
      "../../../crates/paperforge-daemon/src"
    );
    const zhRe = /[\u4e00-\u9fff]/;
    const violations: string[] = [];
    for (const file of ["supervisor.rs", "query_ops.rs", "runtime.rs"]) {
      const full = path.join(rustDir, file);
      if (!fs.existsSync(full)) continue;
      const lines = fs.readFileSync(full, "utf-8").split(/\r?\n/);
      let inTestMod = false;
      lines.forEach((line, idx) => {
        const s = line.trim();
        if (s.startsWith("#[cfg(test)]")) {
          inTestMod = true;
        }
        if (inTestMod || s.startsWith("//")) return;
        if (zhRe.test(s)) {
          violations.push(`${file}:L${idx + 1}: ${s}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });
});

describe("Unified human error translator & daemon notice deduplication", () => {
  it("extracts root error line from multi-line Python tracebacks", () => {
    const tb = [
      "Traceback (most recent call last):",
      '  File "paperforge/cli.py", line 42, in main',
      "    run_sync()",
      "sqlite3.OperationalError: database is locked",
    ].join("\n");
    expect(extractConciseErrorLine(tb)).toBe(
      "sqlite3.OperationalError: database is locked"
    );
    setLanguage({} as never, "en");
    expect(formatHumanError(tb)).toContain("Zotero database is busy");
    setLanguage({} as never, "zh");
    expect(formatHumanError(tb)).toContain("Zotero 数据库正被占用");
  });

  it("translates common network, auth, quota, and missing-runtime failures cleanly in EN & ZH", () => {
    setLanguage({} as never, "en");
    expect(formatHumanError("NO_PYTHON worker missing")).toContain(
      "Compute engine is not installed"
    );
    expect(formatHumanError("HTTP 401 Unauthorized")).toContain("API Key");
    expect(formatHumanError("429 quota exceeded")).toContain("Quota exceeded");
    expect(formatHumanError("ECONNREFUSED 127.0.0.1")).toContain("network");
    expect(formatHumanError("PermissionError: file locked")).toContain(
      "locked"
    );

    setLanguage({} as never, "zh");
    expect(formatHumanError("NO_PYTHON worker missing")).toContain(
      "计算引擎尚未安装"
    );
    expect(formatHumanError("HTTP 401 Unauthorized")).toContain("API Key 无效");
    expect(formatHumanError("429 quota exceeded")).toContain("免费额度已用完");
    expect(formatHumanError("ECONNREFUSED 127.0.0.1")).toContain("网络或代理");
    expect(formatHumanError("PermissionError: file locked")).toContain("占用");

    // Local CLI/daemon timeout must NOT be misclassified as remote network failure
    setLanguage({} as never, "en");
    const localTimeoutEn = formatHumanError(
      "PaperForge command timed out after 20000ms: index --dry-run --json --key 2AGGSMVQ"
    );
    expect(localTimeoutEn).toContain("Local compute engine");
    expect(localTimeoutEn).not.toContain("network");

    setLanguage({} as never, "zh");
    const localTimeoutZh = formatHumanError(
      "PaperForge command timed out after 20000ms: index --dry-run --json --key 2AGGSMVQ"
    );
    expect(localTimeoutZh).toContain("本地计算引擎响应超时");
    expect(localTimeoutZh).not.toContain("远程服务接口");
  });

  it("localizes daemon notice.push by semantic code and suppresses duplicate runtime.install notices", () => {
    setLanguage({} as never, "en");
    const doneEn = formatDaemonNotice({
      code: "runtime.install.done",
      level: "success",
      title: "Python compute engine is ready",
    });
    expect(doneEn?.message).toBe(t("daemon_notice_runtime_install_done"));
    expect(doneEn?.durationMs).toBe(5000);

    // Suppress duplicate toast when Settings onboarding already polls inline
    expect(
      formatDaemonNotice(
        { code: "runtime.install.done", level: "success", title: "Ready" },
        { suppressRuntimeInstall: true }
      )
    ).toBeNull();
    expect(
      formatDaemonNotice(
        {
          code: "runtime.install.failed",
          level: "warning",
          title: "Failed",
          detail: "ECONNREFUSED",
        },
        { suppressRuntimeInstall: true }
      )
    ).toBeNull();

    setLanguage({} as never, "zh");
    const healZh = formatDaemonNotice({
      code: "job.upgrade.heal.done",
      level: "success",
      title: "Background library organization completed",
    });
    expect(healZh?.message).toContain("后台渐进整理已完成");

    const failZh = formatDaemonNotice({
      code: "job.ocr.failed",
      level: "warning",
      title: "Background task did not complete (ocr)",
      detail: "Traceback (most recent call last):\nHTTP 401 Unauthorized",
    });
    expect(failZh?.message).toContain("OCR 全文解析");
    expect(failZh?.message).toContain("API Key 无效");
    expect(failZh?.message).not.toContain("Traceback");
    expect(failZh?.durationMs).toBe(8000);
  });
});

describe("Deterministic Setup & Readiness Decision Tree", () => {
  it("routes every real-world user state to one unambiguous card and next action", async () => {
    const { resolveSetupDecision } =
      await import("../src/services/setup-decision-tree");
    const { createUnknownEnvelope } = await import("../src/constants");

    const readyInst = {
      ...createUnknownEnvelope("installation"),
      user_state: "ready" as const,
      capability_state: "ready" as const,
    };
    const failedInst = {
      ...createUnknownEnvelope("installation"),
      user_state: "detection_failed" as const,
      capability_state: "invalid" as const,
    };
    const readyLib = {
      ...createUnknownEnvelope("library"),
      user_state: "ready" as const,
      capability_state: "ready" as const,
      details: { paper_count: 42 },
    };
    const actionLib = {
      ...createUnknownEnvelope("library"),
      user_state: "action_required" as const,
      capability_state: "needs_action" as const,
    };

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

    setLanguage({} as never, "zh");

    // 0. Hot-swap/updating suppresses transient probe failure & sync error
    const updating = resolveSetupDecision({
      ...base,
      daemonUpdating: true,
      installationEnv: failedInst,
      lastAutoSyncError: "PaperForge daemon shut down",
    });
    expect(updating.id).toBe("engine_updating");
    expect(updating.badgeCls).toBe("checking");

    // 1. Antivirus quarantine takes priority over setup
    const quar = resolveSetupDecision({
      ...base,
      quarantinedBinDir: "C:\\Users\\u\\.paperforge\\bin",
    });
    expect(quar.id).toBe("engine_quarantined");
    expect(quar.codeBlock).toBe("C:\\Users\\u\\.paperforge\\bin");
    expect(quar.primaryAction?.kind).toBe("copy_quarantine_path");

    // 2. Veteran legacy vault upgrade surfaces immediately
    const legacy = resolveSetupDecision({
      ...base,
      upgradePlan: {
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
          fast_cutover_count: 1,
          progressive_heal_count: 0,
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
      },
    });
    expect(legacy.id).toBe("legacy_vault_upgrade");
    expect(legacy.primaryAction?.kind).toBe("open_vault_upgrade");

    // 2a-deferred. Dismissing the veteran banner enters calm compat mode (NEVER ready or sync_needed!)
    const legacyDeferred = resolveSetupDecision({
      ...base,
      libraryEnv: {
        ...actionLib,
        user_state: "action_required",
        reason: { code: "library.index_stale", text: "stale" },
      },
      upgradeBannerDismissed: true,
      upgradePlan: {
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
          fast_cutover_count: 1,
          progressive_heal_count: 0,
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
      },
    });
    expect(legacyDeferred.id).toBe("legacy_vault_deferred");
    expect(legacyDeferred.primaryAction?.kind).toBe("open_vault_upgrade");

    // 2b. Veteran vault with missing/mismatched engine asks to align engine FIRST
    const legacyNoEngine = resolveSetupDecision({
      ...base,
      runtimePointer: null,
      installationEnv: failedInst,
      upgradePlan: legacy.primaryAction
        ? {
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
          }
        : null,
    });
    expect(legacyNoEngine.id).toBe("engine_not_installed");

    // 4. Version mismatch offers 1-click engine update (not Step 1 install!)
    const mismatch = resolveSetupDecision({
      ...base,
      runtimePointer: {
        schemaVersion: 1,
        pythonPath: "/opt/pf/python",
        paperforgeVersion: "2.0.2",
      },
      expectedVersion: "2.0.4",
      installationEnv: failedInst,
    });
    expect(mismatch.id).toBe("engine_version_mismatch");
    expect(mismatch.primaryAction?.kind).toBe("update_engine");

    // 5. Brand-new user with no runtime pointer sees Step 1
    const fresh = resolveSetupDecision({
      ...base,
      runtimePointer: null,
      installationEnv: failedInst,
    });
    expect(fresh.id).toBe("engine_not_installed");
    expect(fresh.primaryAction?.kind).toBe("start_setup_step1");

    // 6. Existing installed runtime whose probe failed sees Refresh + Repair (NEVER Step 1!)
    const probeFailed = resolveSetupDecision({
      ...base,
      installationEnv: failedInst,
    });
    expect(probeFailed.id).toBe("engine_probe_failed");
    expect(probeFailed.primaryAction?.kind).toBe("refresh_status");
    expect(probeFailed.secondaryAction?.kind).toBe("repair_engine");

    // 7. Engine ready, Zotero not configured -> Step 2
    const step2 = resolveSetupDecision({
      ...base,
      libraryEnv: actionLib,
      zoteroDataDir: "",
    });
    expect(step2.id).toBe("zotero_not_configured");
    expect(step2.primaryAction?.kind).toBe("connect_zotero");
    expect(step2.body).toContain("42");

    // 7b. Backend reports library.zotero_missing -> MUST show Step 2 even when
    // settings cached a Zotero path and a stale auto-sync error string.
    const zoteroMissingOverride = resolveSetupDecision({
      ...base,
      libraryEnv: {
        ...actionLib,
        user_state: "setup_required",
        capability_state: "missing_input",
        reason: {
          code: "library.zotero_missing",
          text: "Zotero data directory not configured",
        },
      },
      zoteroDataDir: "X:\\Mock\\Zotero",
      lastAutoSyncError: "Zotero data directory not configured",
    });
    expect(zoteroMissingOverride.id).toBe("zotero_not_configured");
    expect(zoteroMissingOverride.primaryAction?.kind).toBe("connect_zotero");

    // 7c. Zotero directory exists, but user has not chosen folders yet -> zotero_scope_required
    const scopeRequired = resolveSetupDecision({
      ...base,
      libraryEnv: {
        ...actionLib,
        user_state: "action_required",
        capability_state: "needs_action",
        reason: { code: "library.index_missing", text: "index missing" },
      },
      zoteroScopeRequired: true,
    });
    expect(scopeRequired.id).toBe("zotero_scope_required");
    expect(scopeRequired.primaryAction?.kind).toBe("connect_zotero");

    // 7d. Already-synced stale library or active sync error must never be demoted back to zotero_scope_required
    const staleWithScopeRace = resolveSetupDecision({
      ...base,
      libraryEnv: {
        ...actionLib,
        user_state: "action_required",
        capability_state: "needs_action",
        reason: { code: "library.index_stale", text: "stale" },
      },
      zoteroScopeRequired: true,
    });
    expect(staleWithScopeRace.id).toBe("library_sync_needed");

    const syncErrorWithScopeRace = resolveSetupDecision({
      ...base,
      libraryEnv: actionLib,
      lastAutoSyncError: "Sync failed (exit code 1)",
      zoteroScopeRequired: true,
    });
    expect(syncErrorWithScopeRace.id).toBe("library_sync_error");

    const manualSyncFailedWithScopeRace = resolveSetupDecision({
      ...base,
      libraryEnv: {
        ...actionLib,
        severity: "error",
        reason: {
          code: "library.sync_failed",
          text: "Library sync failed (exit code 1)",
        },
      },
      lastAutoSyncError: null,
      zoteroScopeRequired: true,
    });
    expect(manualSyncFailedWithScopeRace.id).toBe("library_sync_error");

    // 7.5 Library syncing shows active progress card without raw error
    const syncing = resolveSetupDecision({
      ...base,
      librarySyncing: true,
      syncDetail: "Step 3/5: Building library index…",
      progressCurrent: 3,
      progressTotal: 5,
      progressElapsedText: "Running for 6s in background",
    });
    expect(syncing.id).toBe("library_syncing");
    expect(syncing.progress).toEqual({
      current: 3,
      total: 5,
      detail: "Step 3/5: Building library index…",
      elapsed: "Running for 6s in background",
    });

    // 7.6 Normal stale index without error shows friendly Sync Now card (never raw English "Library index is stale")
    const staleLib = resolveSetupDecision({
      ...base,
      libraryEnv: {
        ...actionLib,
        user_state: "action_required",
        capability_state: "needs_action",
        reason: {
          code: "library.index_stale",
          text: "Library index is stale (1358 papers — export files changed since last sync)",
        },
      },
    });
    expect(staleLib.id).toBe("library_sync_needed");
    expect(staleLib.primaryAction?.kind).toBe("retry_sync");
    expect(staleLib.body).not.toContain("Library index is stale");

    // 0b. Engine updating embeds live step progress detail
    const updatingDetail = resolveSetupDecision({
      ...base,
      runtimeUpdating: true,
      engineUpdateDetail: "Step 4/5: Installing compute & AI dependencies…",
      progressCurrent: 4,
      progressTotal: 5,
    });
    expect(updatingDetail.id).toBe("engine_updating");
    expect(updatingDetail.progress?.current).toBe(4);
    expect(updatingDetail.progress?.detail).toContain("Step 4/5");

    // 8. Sync error -> Retry Sync
    const syncErr = resolveSetupDecision({
      ...base,
      lastAutoSyncError: "Zotero 数据库正被占用",
    });
    expect(syncErr.id).toBe("library_sync_error");
    expect(syncErr.primaryAction?.kind).toBe("retry_sync");

    // 9. Ready!
    const ok = resolveSetupDecision(base);
    expect(ok.id).toBe("ready");
    expect(ok.badgeCls).toBe("ready");
    expect(ok.title).toContain("42");

    // Live phase translator (EN & ZH) + elapsed helper
    setLanguage({} as never, "zh");
    expect(
      formatLiveTaskPhase("sync", "verify_library", 4, 5, "1358")
    ).toContain("1358");
    expect(
      formatLiveTaskPhase("runtime.update", "downloading_wheel", 3, 5)
    ).toContain("步骤 3/5");
    expect(formatElapsedDuration(1000, 76_000)).toBe("1m 15s");
  });
});
