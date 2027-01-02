import type { ActionRequest, ActionScope } from "./client/action-contract";
import type { ProbeEnvelope } from "./client/probe-types";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createHash } from "crypto";
import {
  Plugin,
  Scope,
  Setting,
  App,
  MarkdownView,
  TFile,
  WorkspaceLeaf,
  requestUrl,
} from "obsidian";
import {
  VIEW_TYPE_PAPERFORGE,
  VIEW_TYPE_PAPERFORGE_PDF,
  VIEW_TYPE_PF_BASE_TABLE,
  VIEW_TYPE_UI_GALLERY,
  PF_ICON_ID,
  ACTIONS,
  DEFAULT_SETTINGS,
  PaperForgeSettings,
  isPaperMissingPdf,
} from "./constants";

const LEGACY_PLAINTEXT_SECRET_KEYS: ReadonlySet<string> = new Set([
  "paddleocr_token",
  "paddleocr_api_key",
  "easyscholar_key",
  "trans_api_key",
  "mineru_api_key",
  "openai_api_key",
  "vector_db_api_key",
  "deepseek_api_key",
  "siliconflow_api_key",
  "anthropic_api_key",
  "mistral_api_key",
  "zotero_api_key",
]);
import { t, setLanguage, getActiveLang } from "./i18n";
import {
  classifyVaultUpgradeSyncError,
  formatDaemonNotice,
  formatElapsedDuration,
  formatHumanError,
  formatLiveTaskPhase,
} from "./services/feedback";
import { runtimeLogger } from "./services/runtime-logger";
import { FeedbackModal, type FeedbackCategory } from "./views/feedback-modal";
import {
  QuickGuideModal,
  type QuickGuideTabId,
} from "./views/quick-guide-modal";
import { QuickKeyModal } from "./views/quick-key-modal";
import { WhatsNewModal } from "./views/whats-new-modal";
import {
  classifyUpgradeTier,
  resolveReleaseNotesPlan,
  shouldAutoPopupReleaseNotes,
  type ReleaseNoteEntry,
} from "./services/release-notes";
import { pfNotify } from "./services/notify";
import {
  MAX_CHECKSUMS_BYTES,
  createObsidianRequestFetcher,
  ensureNativeDaemonDownloaded,
  readNativeDaemonMeta,
  resolveNativeDaemonBinary,
} from "./services/native-daemon";
import {
  ensureAllCompanionBinaries,
  ensureSkillsBundleDownloaded,
  skillsBundleDir,
} from "./services/companion-bins";
import { normalizeSemverForCompare } from "./services/setup-decision-tree";
import {
  resolveElectronSessionProxy,
  setCachedSystemProxy,
} from "./services/system-proxy";
import { PaperForgeSettingTab } from "./settings";
import {
  renderActivityPopover,
  updateActivityProgress,
  type ActivityOcrBatchItem,
  type ActivityOcrBatchSummary,
  type ActivityPopoverProps,
} from "./views/activity-popover";
import { orchestrateFromSync } from "./services/next-actions-bridge";
import { PaperForgeStatusView } from "./views/dashboard";
import { PaperForgeBasesView } from "./views/paperforge-base-view";
import {
  PaperForgeFloatingOrb,
  type FloatingOrbOptions,
  type OrbCitationItem,
  type OrbContextMode,
  type OrbToolboxBridge,
} from "./views/floating-orb";
import {
  PaperForgeQuickSwitcherModal,
  formatCitationToken,
  formatPaperCitation,
  scorePaperQuickMatch,
} from "./views/quick-switcher";
import { openVaultFileSafely } from "./views/paper-interactions";
import { PaperForgeCitationSuggest } from "./views/citation-suggest";
import { PaperForgeGalleryView } from "./views/ui-gallery";
import { DeepSearchSessionStore } from "./views/deep-search-session";
import { OcrPaperDiagnosticModal } from "./views/ocr-diagnostic-modal";
import { VersionRestoreModal } from "./views/version-restore-modal";
import { PaperForgeWelcomeModal } from "./views/welcome-modal";
import {
  PaperForgePdfView,
  type PdfAnnotatorOpenState,
} from "./views/pdf-annotator";
import {
  PaperForgeConfirmModal,
  PaperForgeModal,
  PaperForgeSetupWizardModal,
  checkOrphanState,
} from "./views/modals";
import { CommandRegistry } from "./uikit/commands";
import { LAYER_PRIORITY, LayerStack } from "./uikit/layer-stack";
import { ToastQueue } from "./uikit/toast";
import { VaultStateStore } from "./state/vault-store";
import { PaperForgeUpgradeModal } from "./views/upgrade-modal";
import {
  applyPathConfigFromList,
  isConfigHydrated,
  readPathConfig,
  resolveVaultPaths,
} from "./services/runtime-paths";
import {
  collectLegacyDomainNames,
  parseZoteroScopeStoredValue,
} from "./services/zotero-import-scope";
import {
  PaperForgeClient,
  NodeProcessTransport,
  exactDerivedOnlyKeys,
  formatAgentClientName,
  resolvePaperForgeHomeDir,
  type AgentPresenceSnapshotDto,
  type BaseTableSnapshotDto,
  type VaultUpgradePlanDto,
  type DaemonJobDto,
  type OcrUpgradesReportDto,
  type OrgFolderDto,
  type OrgTreeDto,
} from "./client";
import { dumpTrace, setTraceEnabled } from "./client/trace";

/** Thin confirm modal for the one-time plugin-assisted config migration. */
class ConfirmMigrationModal extends PaperForgeModal {
  private readonly _layerId = "pf-confirm-migration-modal";
  private _busy = false;

  constructor(
    app: App,
    private readonly summary: string,
    private readonly onConfirm: () => Promise<void>,
    private readonly layerStack?: LayerStack | null
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle(t("migrate_modal_title"));
    contentEl.createEl("p", {
      text: t("migrate_modal_intro"),
    });
    const pre = contentEl.createEl("pre", { cls: "pf-migration-summary" });
    pre.setText(this.summary);
    contentEl.createEl("p", {
      text: t("migrate_modal_rules"),
      cls: "setting-item-description",
    });
    const actions = contentEl.createDiv({ cls: "pf-modal-actions" });
    const cancel = actions.createEl("button", {
      text: t("migrate_modal_cancel"),
    });
    cancel.type = "button";
    cancel.addEventListener("click", () => {
      if (!this._busy) this.close();
    });
    const go = actions.createEl("button", { text: t("migrate_modal_confirm") });
    go.type = "button";
    go.addEventListener("click", () => {
      if (this._busy) return;
      this._busy = true;
      cancel.disabled = true;
      go.disabled = true;
      void this.onConfirm().finally(() => {
        this._busy = false;
        this.close();
      });
    });
    this.installA11y({
      role: "alertdialog",
      initialFocusEl: cancel,
      canClose: () => !this._busy,
      layerStack: this.layerStack ?? null,
      layerId: this._layerId,
      layerPriority: LAYER_PRIORITY.modal,
      onLayerDismiss: () => {
        if (!this._busy) this.close();
      },
    });
  }

  onClose(): void {
    this.cleanupA11y();
    this.contentEl.empty();
  }
}

/** Deterministic SHA-256 across all files in a skill directory (SKILL.md,
 * scripts/, molecules/, atoms/, etc.). Returns null if the directory is absent. */
export function computeSkillTreeDigest(skillDir: string): string | null {
  try {
    if (!fs.existsSync(skillDir) || !fs.statSync(skillDir).isDirectory()) {
      return null;
    }
    const relFiles: string[] = [];
    const walk = (dir: string, relPrefix: string) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const ent of entries) {
        if (
          ent.name === "__pycache__" ||
          ent.name === ".DS_Store" ||
          ent.name.endsWith(".pyc") ||
          ent.name.endsWith(".tmp")
        ) {
          continue;
        }
        const full = path.join(dir, ent.name);
        const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          walk(full, rel);
        } else if (ent.isFile()) {
          relFiles.push(rel);
        }
      }
    };
    walk(skillDir, "");
    if (relFiles.length === 0) return null;
    relFiles.sort();
    const h = createHash("sha256");
    for (const rel of relFiles) {
      h.update(rel, "utf-8");
      h.update("\0", "utf-8");
      h.update(fs.readFileSync(path.join(skillDir, rel)));
      h.update("\0", "utf-8");
    }
    return h.digest("hex");
  } catch {
    return null;
  }
}

/** Content fingerprint for the skill-sync short-circuit: plugin version plus
 * SHA-256 of the full skill hub tree (or SKILL.md fallback for callers passing
 * raw bytes) and agent-installs.json bytes (missing = "missing").
 * Pure/testable; callers pass file contents or hubTreeDigest/hubDir. */
export function computeSkillSyncSignature(input: {
  pluginVersion: string;
  hubSkillMd?: Buffer | string | null;
  hubTreeDigest?: string | null;
  hubDir?: string | null;
  agentInstalls?: Buffer | string | null;
}): string {
  const fp = (v: Buffer | string | null | undefined) =>
    v == null
      ? "missing"
      : createHash("sha256")
          .update(typeof v === "string" ? Buffer.from(v, "utf-8") : v)
          .digest("hex");
  const hubFp =
    input.hubTreeDigest !== undefined
      ? input.hubTreeDigest || "missing"
      : input.hubDir
        ? computeSkillTreeDigest(input.hubDir) || fp(input.hubSkillMd)
        : fp(input.hubSkillMd);
  return `${input.pluginVersion}:${hubFp}:${fp(input.agentInstalls)}`;
}

export const MAX_PROTOCOL_PAGE = 100000;

/** Sanitize untrusted `obsidian://paperforge?...` URI params before use. */
export function sanitizePaperForgeProtocolParams(
  params: { [key: string]: unknown } | null | undefined
): {
  action: string;
  key: string;
  query: string;
  page: number | undefined;
  annId: string | undefined;
  issues: string[];
} {
  const clean = (v: unknown, max: number): string =>
    String(v ?? "")
      .split("")
      .filter((ch) => {
        const c = ch.charCodeAt(0);
        return c > 0x1f && c !== 0x7f;
      })
      .join("")
      .trim()
      .slice(0, max);
  // Obsidian reserves/overwrites the query `action` key with the registered
  // protocol handler id (`paperforge`), so real links must pass sub-actions
  // as `target`; accept `action` as a direct-dispatch/back-compat fallback.
  const action = clean(params?.target ?? params?.action, 64);
  const key = clean(params?.key, 128);
  const query = clean(params?.q ?? params?.query, 512);
  const issues: string[] = [];
  const pageRaw = clean(params?.page, 32);
  const pageDigits = /^[0-9]+$/.test(pageRaw) ? Number(pageRaw) : NaN;
  const page =
    Number.isSafeInteger(pageDigits) &&
    pageDigits > 0 &&
    pageDigits <= MAX_PROTOCOL_PAGE
      ? pageDigits
      : undefined;
  if (pageRaw.length > 0 && page === undefined) issues.push("page");
  const annRaw = clean(params?.ann, 128);
  const annId =
    annRaw.length > 0 && /^[A-Za-z0-9_-]+$/.test(annRaw) ? annRaw : undefined;
  if (annRaw.length > 0 && annId === undefined) issues.push("ann");
  return { action, key, query, page, annId, issues };
}

/** Explicit success contract for daemon `skill-sync-all` data payload. */
export function isSkillSyncResponseSuccessful(res: unknown): boolean {
  if (!res || typeof res !== "object" || Array.isArray(res)) return false;
  const r = res as Record<string, unknown>;
  if (r.ok === false) return false;
  if (r.hub_exists !== true) return false;
  if (typeof r.hub_digest !== "string" || r.hub_digest.length === 0)
    return false;
  if (!Array.isArray(r.errors) || r.errors.length > 0) return false;
  for (const key of [
    "updated",
    "up_to_date",
    "customized_preserved",
    "pruned",
    "total_registered",
  ]) {
    const value = r[key];
    if (!Number.isInteger(value) || (value as number) < 0) return false;
  }
  return true;
}

/** Persist the skill-sync signature atomically only when the daemon response is explicit success. */
export function persistSkillSyncSignatureIfSuccessful(params: {
  res: unknown;
  sigFile: string;
  sig: string;
}): boolean {
  if (!isSkillSyncResponseSuccessful(params.res)) return false;
  const dir = path.dirname(params.sigFile);
  const tmpFile = `${params.sigFile}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpFile, JSON.stringify({ sig: params.sig }), "utf-8");
    fs.renameSync(tmpFile, params.sigFile);
    return true;
  } catch {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      // Ignore temp cleanup failure
    }
    return false;
  }
}

export interface ActiveBackgroundTask {
  kind: "sync" | "ocr" | "embed" | "heal" | "runtime" | "index";
  label: string;
  phase?: string;
  detail?: string;
  startedAt?: number;
  current?: number;
  total?: number;
  progressPct?: number;
  key?: string;
  jobId?: string;
  pausable?: boolean;
  ocrBatch?: ActivityOcrBatchSummary;
}

interface OcrBatchState {
  total: number;
  completed: number;
  failed: number;
  items: Map<string, ActivityOcrBatchItem>;
  settled: Set<string>;
}

function summarizeOcrBatch(
  batch: OcrBatchState | null | undefined,
  fallbackTotal = 0
): ActivityOcrBatchSummary | undefined {
  if (!batch) return undefined;
  const activeItems: ActivityOcrBatchItem[] = [];
  for (const item of batch.items.values()) {
    if (
      !batch.settled.has(item.key) &&
      item.phase !== "done" &&
      item.phase !== "failed"
    ) {
      activeItems.push(item);
    }
  }
  const active = activeItems.length;
  const total = batch.total || fallbackTotal || 0;
  const pending = Math.max(0, total - batch.completed - batch.failed - active);
  return {
    completed: batch.completed,
    active,
    pending,
    failed: batch.failed,
    items: activeItems,
  };
}

/** Stage labels for a daemon `index.run` job, reusing existing i18n strings. */
function formatIndexTaskPhase(phase?: string | null): string {
  switch (String(phase ?? "").trim()) {
    case "ocr":
      return t("activity_ocr") || "Parsing fulltext";
    case "derived_rebuild":
      return t("ocr_activity_rebuild") || "Rebuilding OCR derived artifacts…";
    case "memory":
      return t("action_memory_build") || "Build memory index";
    case "embedding":
      return t("activity_embed") || "Building embeddings";
    default:
      return t("index_status_indexing") || "Indexing";
  }
}

type RefreshHost = {
  refreshBaseSnapshot?: PaperForgePlugin["refreshBaseSnapshot"];
  _baseSnapshotCache?: BaseTableSnapshotDto | null;
  _lastBackgroundError?: {
    scope: string;
    message: string;
    at: number;
  } | null;
};

function logBackgroundError(host: unknown, scope: string, err: unknown): void {
  const message =
    err instanceof Error ? err.message : String(err ?? "unknown error");
  const at = Date.now();
  const plugin = host as RefreshHost | null | undefined;
  if (plugin) plugin._lastBackgroundError = { scope, message, at };
  console.warn(`[paperforge] background error (${scope}): ${message}`, {
    scope,
    message,
    at,
  });
}

function refreshBaseSnapshotLogged(
  host: unknown,
  changedKeys: string[],
  scope: string
) {
  const plugin = host as RefreshHost;
  try {
    return Promise.resolve(plugin.refreshBaseSnapshot?.(changedKeys)).catch(
      (err) => {
        logBackgroundError(plugin, scope, err);
        return plugin._baseSnapshotCache ?? null;
      }
    );
  } catch (err) {
    logBackgroundError(plugin, scope, err);
    return Promise.resolve(plugin._baseSnapshotCache ?? null);
  }
}

export const QUIET_BUTLER_SAFE_CHECKS: readonly string[] = [
  "bases.broken_indentation",
  "agent.skill_or_mcp_drift",
];

export function selectQuietButlerCheckIds(
  report:
    | {
        findings?: Array<{
          check_id?: string;
          tier?: number;
          action_kind?: string;
          dismissed?: boolean;
          blocker?: unknown;
        }>;
      }
    | null
    | undefined
): string[] {
  const findings = report?.findings;
  if (!Array.isArray(findings) || findings.length === 0) return [];
  const safeSet = new Set<string>(QUIET_BUTLER_SAFE_CHECKS);
  const selected = new Set<string>();
  for (const f of findings) {
    if (!f || typeof f !== "object") continue;
    const checkId = typeof f.check_id === "string" ? f.check_id.trim() : "";
    if (!checkId || !safeSet.has(checkId)) continue;
    if (
      typeof f.tier !== "number" ||
      !Number.isFinite(f.tier) ||
      f.tier < 0 ||
      f.tier > 1
    ) {
      continue;
    }
    if (f.dismissed) continue;
    const isBlocked =
      f.blocker != null &&
      f.blocker !== false &&
      (typeof f.blocker !== "string" || f.blocker.trim().length > 0);
    if (isBlocked) continue;
    selected.add(checkId);
  }
  return Array.from(selected);
}

export default class PaperForgePlugin extends Plugin {
  /** agent_platform choices from Python's config list (#142) — empty until hydrated. */
  agentPlatformChoices: string[] = [];

  /** #161/R: embed status read model cache (embed status --json). */
  _embedStatusCache: Record<string, unknown> = {};

  settings!: PaperForgeSettings;
  private _autoSyncRunning = false;
  private _lastSyncTime: string | null = null;
  private _pollTimer: ReturnType<typeof setInterval> | null = null;
  private _lastLocalStatus:
    | import("./client/paperforge-client").LocalEmbedStatusDto
    | null = null;
  private _embedReadGeneration = 0;
  private _embedProgress = { current: 0, total: 0, key: "" };
  private _embedStderr = "";
  private _ocrRunning = false;
  /** Renderer-local fallback covers an `index.run` (not a bare `ocr.run`) while true. */
  private _indexRunLocal = false;
  // ponytail: daemon phase events carry no counts, so remember the last projected
  // (phase, current, total) per index job to omit the previous stage's stale denominator.
  private _indexStageByJob = new Map<
    string,
    {
      phase: string;
      current: number;
      total: number;
      waitingForProgress: boolean;
    }
  >();
  _memoryStatusText: string | null = null;
  _ocrProgress: {
    current: number;
    total: number;
    key: string;
    progressPct?: number;
  } = { current: 0, total: 0, key: "" };
  private _ocrBatch: OcrBatchState | null = null;
  private _activeIndexBatchKeys = new Set<string>();
  private _settingTab: PaperForgeSettingTab | null = null;
  private _baseSnapshotCache: BaseTableSnapshotDto | null = null;
  private _unknownSettingsExtras: Record<string, unknown> = {};
  private _saveSettingsChain: Promise<void> = Promise.resolve();
  private _searchItemsMemo: {
    snap: BaseTableSnapshotDto | null;
    seq: number;
    items: Array<{
      key: string;
      title: string;
      firstAuthor?: string;
      year?: string;
      journal?: string;
      citekey?: string;
      notePath?: string;
      hasPdf: boolean;
      badge?: string;
    }>;
  } = { snap: null, seq: -1, items: [] };
  /** Last snapshot refresh error (cleared to null on successful refresh) so Base view can render offline/error state honestly. */
  lastBaseSnapshotError: string | null = null;
  private _lastStateSeq = -1;
  private _baseReadId = 0;
  private _baseAppliedReadId = 0;
  private _refreshAssetsOnReconnect = false;
  private _stateSeqWatcher: fs.FSWatcher | null = null;
  private _pendingStateSeq: number | null = null;
  private _stateSeqFile: string | null = null;
  private _stateSeqReconcileTimer: ReturnType<typeof setInterval> | null = null;
  private _stateSeqFocusTarget: Window | null = null;
  private _stateSeqFocusHandler: (() => void) | null = null;
  private _stateSeqRetryAttempt = 0;
  private _snapshotRefreshInFlight: Promise<BaseTableSnapshotDto | null> | null =
    null;
  private _snapshotRefreshQueued = false;
  private _snapshotRefreshQueuedKeys: string[] = [];
  private _snapshotRefreshQueuedPromise: Promise<BaseTableSnapshotDto | null> | null =
    null;
  private _snapshotRefreshQueuedResolve:
    | ((value: BaseTableSnapshotDto | null) => void)
    | null = null;
  private _lastBackgroundError: {
    scope: string;
    message: string;
    at: number;
  } | null = null;
  private _stateSeqTimer: ReturnType<typeof setTimeout> | null = null;
  private _agentPresence: AgentPresenceSnapshotDto | null = null;
  readonly deepSearchSession = new DeepSearchSessionStore();
  private _agentPresenceInFlight: Promise<AgentPresenceSnapshotDto | null> | null =
    null;
  private _lastAgentPresenceAt = 0;
  private _cssChangeRef: unknown = null;
  private _agentSessionsWatcher: fs.FSWatcher | null = null;
  private _agentSessionsDirWatcher: fs.FSWatcher | null = null;
  private _agentSessionsWatchTimer: ReturnType<typeof setTimeout> | null = null;
  private _agentStatusBarEl: HTMLElement | null = null;
  private _daemonJobs = new Map<string, DaemonJobDto>();
  private _unsubscribeDaemon: (() => void) | null = null;
  private _upgradePlanCache: VaultUpgradePlanDto | null = null;
  private _upgradePlanLoaded = false;
  private _upgradePlanInFlight: Promise<VaultUpgradePlanDto | null> | null =
    null;
  private _syncAfterHealVault: string | null = null;
  private _healResumeAttempted = false;
  private _healResumeAttempts = 0;
  private _pageCacheAuditAttempted = false;
  private _bgAssetRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private _bgAssetRefreshInFlight = false;
  private _bgAssetRefreshLastStaleCount: number | null = null;
  private _bgAssetRefreshStallCount = 0;
  private _bgAssetRefreshStopped = false;
  private _bgAssetRefreshHasRun = false;
  private _postUpgradeSyncAttempted = false;
  private _upgradeBannerDismissedForSession = false;
  private _vaultHealthCache:
    | import("./client/paperforge-client").VaultHealthScanDto
    | null = null;
  private _vaultHealthError: { code?: string; message: string } | null = null;
  private _quarantinedBinDir: string | null = null;
  private _upgradeModalOpen = false;
  private _lastAutoSyncError: { message: string; at: number } | null = null;
  private _pendingReleaseNotesVersion: string | null = null;
  private _daemonUpdating = false;
  private _startupDaemonCheckPending = false;
  _ocrAutoUpgradeInFlight = false;
  _ocrAutoUpgradePausedByUser = false;
  private _ocrAutoUpgradeAttemptedSig = "";
  _ocrUpgradesReport: OcrUpgradesReportDto | null = null;
  private _syncStartedAt: number | null = null;
  private _statusBarHeartbeat: ReturnType<typeof setInterval> | null = null;
  private _settingTabRefreshThrottleTimer: ReturnType<
    typeof setTimeout
  > | null = null;
  private _lastSettingTabRefreshAt = 0;
  private _unloaded = false;
  private _welcomeModalShown = false;
  readonly vaultStore = new VaultStateStore();
  private _startupDeferTimer: ReturnType<typeof setTimeout> | null = null;
  private _splitPdfLeaf: WorkspaceLeaf | null = null;
  private _splitNoteLeaf: WorkspaceLeaf | null = null;
  private _lastSyncedZoteroSig: string | null = null;
  private _statusBarEl: HTMLElement | null = null;
  private _floatingOrb: PaperForgeFloatingOrb | null = null;
  private _localFetchTask: {
    current: number;
    total: number;
    phase?: string;
    key?: string;
    startedAt: number;
  } | null = null;
  private _activeBaseOrgFolderId: string | null = null;
  private _cachedOrgFolders: OrgFolderDto[] = [];
  private _lastOrbPanelLeaf: WorkspaceLeaf | null = null;
  private _morphSearchScope: Scope | null = null;
  private _morphSearchScopeActive = false;
  private _recentDaemonNotices: Array<{
    id: string;
    level: string;
    message: string;
    at: number;
  }> = [];
  private _statusPopoverEl: HTMLElement | null = null;
  private _statusPopoverCleanup: (() => void) | null = null;
  private _statusPopoverFilter: "all" | "alerts" = "all";
  private _statusPopoverRefreshTimer: ReturnType<typeof setTimeout> | null =
    null;
  private _lastStatusPopoverRefreshAt = 0;
  private _autoHealAttempted = false;
  private _autoHealTimer: ReturnType<typeof setTimeout> | null = null;
  private _popoutWindows = new Set<Window>();
  private _localFiltersCache: Record<
    string,
    {
      query?: string;
      domain?: string;
      collection?: string;
      status?: string;
      minIf?: number;
    }
  > | null = null;

  private _client: PaperForgeClient | null = null;
  readonly commandRegistry = new CommandRegistry();
  public readonly layerStack = new LayerStack();
  public readonly toastQueue = new ToastQueue();
  private _quietButlerAutoHealDone = false;
  private readonly _onLayerStackKeyDown = (ev: KeyboardEvent): void => {
    if (ev.isComposing || ev.keyCode === 229) return;
    if (ev.key !== "Escape") return;
    this.layerStack.handleKeyDown(ev);
  };

  getCommandRegistry(): CommandRegistry {
    return this.commandRegistry;
  }

  isDaemonUpdating(): boolean {
    return this._daemonUpdating;
  }

  isStartupDaemonCheckPending(): boolean {
    return this._startupDaemonCheckPending;
  }

  isRuntimeUpdating(): boolean {
    if (!this._daemonJobs) return false;
    for (const dj of this._daemonJobs.values()) {
      if (
        dj.kind === "runtime.install" ||
        dj.kind === "runtime.update" ||
        dj.kind === "runtime.repair"
      ) {
        return true;
      }
    }
    return false;
  }

  isSyncing(): boolean {
    if (this._autoSyncRunning) return true;
    if (!this._daemonJobs) return false;
    for (const dj of this._daemonJobs.values()) {
      if (dj.kind === "sync") return true;
    }
    return false;
  }

  isHealing(): boolean {
    if (!this._daemonJobs) return false;
    for (const dj of this._daemonJobs.values()) {
      if (dj.kind === "upgrade.heal") return true;
    }
    return false;
  }

  setManualSyncActive(active: boolean): void {
    this._autoSyncRunning = active;
    this._syncStartedAt = active ? Date.now() : null;
    this._emitStateChanged();
  }

  getLiveTaskSummary(kind: "runtime" | "sync" | "heal"): {
    phaseText: string;
    current: number;
    total: number;
    startedAt: number | null;
  } | null {
    if (kind === "runtime") {
      let rtJob: DaemonJobDto | null = null;
      for (const dj of this._daemonJobs.values()) {
        if (
          dj.kind === "runtime.install" ||
          dj.kind === "runtime.update" ||
          dj.kind === "runtime.repair"
        ) {
          rtJob = dj;
          break;
        }
      }
      if (!rtJob && !this._daemonUpdating) return null;
      if (!rtJob) {
        return {
          phaseText: t("activity_daemon_updating") || "Updating local service",
          current: 0,
          total: 5,
          startedAt: null,
        };
      }
      const tot = rtJob.total > 0 ? rtJob.total : 5;
      return {
        phaseText: formatLiveTaskPhase(
          rtJob.kind,
          rtJob.phase,
          rtJob.current,
          tot,
          rtJob.item_id
        ),
        current: rtJob.current,
        total: tot,
        startedAt: rtJob.started_at > 0 ? rtJob.started_at * 1000 : null,
      };
    }
    if (kind === "heal") {
      let healJob: DaemonJobDto | null = null;
      for (const dj of this._daemonJobs.values()) {
        if (dj.kind === "upgrade.heal") {
          healJob = dj;
          break;
        }
      }
      if (!healJob) return null;
      const hTot = healJob.total > 0 ? healJob.total : 5;
      return {
        phaseText: formatLiveTaskPhase(
          "upgrade.heal",
          healJob.phase,
          healJob.current,
          hTot,
          healJob.item_id
        ),
        current: healJob.current,
        total: hTot,
        startedAt: healJob.started_at > 0 ? healJob.started_at * 1000 : null,
      };
    }

    let syncJob: DaemonJobDto | null = null;
    for (const dj of this._daemonJobs.values()) {
      if (dj.kind === "sync") {
        syncJob = dj;
        break;
      }
    }
    if (!syncJob && !this._autoSyncRunning) return null;
    const tot = syncJob && syncJob.total > 0 ? syncJob.total : 5;
    const cur = syncJob ? syncJob.current : 0;
    const startedAt =
      syncJob && syncJob.started_at > 0
        ? syncJob.started_at * 1000
        : this._syncStartedAt;
    return {
      phaseText: syncJob
        ? formatLiveTaskPhase("sync", syncJob.phase, cur, tot, syncJob.item_id)
        : t("phase_sync_starting"),
      current: cur,
      total: tot,
      startedAt,
    };
  }

  private _scheduleThrottledSettingsRefresh(): void {
    const now = Date.now();
    if (now - this._lastSettingTabRefreshAt >= 200) {
      this._lastSettingTabRefreshAt = now;
      if (this._settingTabRefreshThrottleTimer) {
        clearTimeout(this._settingTabRefreshThrottleTimer);
        this._settingTabRefreshThrottleTimer = null;
      }
      this._refreshStatusPopoverIfOpen(false, true);
      this._floatingOrb?.update();
      this._settingTab?.refreshTaskProgress?.();
      return;
    }
    if (this._settingTabRefreshThrottleTimer) return;
    this._settingTabRefreshThrottleTimer = setTimeout(() => {
      this._settingTabRefreshThrottleTimer = null;
      this._lastSettingTabRefreshAt = Date.now();
      this._refreshStatusPopoverIfOpen(false, true);
      this._floatingOrb?.update();
      this._settingTab?.refreshTaskProgress?.();
    }, 200);
  }

  getQuarantinedBinDir(): string | null {
    return this._quarantinedBinDir;
  }

  private _refreshSettingTabIfOpen(): void {
    const tab = this._settingTab as unknown as {
      refreshIfOpen?: () => void;
      display?: () => void;
    } | null;
    if (!tab) return;
    if (typeof tab.refreshIfOpen === "function") {
      tab.refreshIfOpen();
    } else if (typeof tab.display === "function") {
      tab.display();
    }
  }

  dismissQuarantineBanner(): void {
    this._quarantinedBinDir = null;
    this._emitStateChanged();
    this._refreshSettingTabIfOpen();
  }

  getLastAutoSyncError(): { message: string; at: number } | null {
    return this._lastAutoSyncError;
  }

  clearLastAutoSyncError(): void {
    this._lastAutoSyncError = null;
    this._emitStateChanged();
  }

  getPendingReleaseNotesVersion(): string | null {
    return this._pendingReleaseNotesVersion;
  }

  dismissPendingReleaseNotes(): void {
    const v = this._pendingReleaseNotesVersion || this.manifest?.version;
    this._pendingReleaseNotesVersion = null;
    if (v) {
      this.settings.last_seen_version = v;
      void this.saveSettings();
    }
    this._emitStateChanged();
    this._refreshSettingTabIfOpen();
  }

  getClient(): PaperForgeClient {
    if (!this._client) {
      const vaultPath =
        (this.app.vault.adapter as unknown as { basePath?: string })
          ?.basePath ?? "";
      const transport = new NodeProcessTransport({
        vaultPath,
      });
      this._client = new PaperForgeClient({
        transport,
        vaultPath,
        syncBlockReason: () =>
          this._settingTab?.hasUnappliedLibraryChanges
            ? t("library_apply_before_sync")
            : null,
      });
      this._unsubscribeDaemon?.();
      this._unsubscribeDaemon = this._client.onDaemonEvent((ev) => {
        this._handleDaemonPushEvent(ev);
      });
    }
    return this._client;
  }

  private _handleDaemonPushEvent(ev: {
    event: string;
    data?: Record<string, unknown>;
  }): void {
    if (ev.event === "daemon.disconnected") {
      this._refreshAssetsOnReconnect = true;
      if (this._daemonJobs && this._daemonJobs.size > 0) {
        this._daemonJobs.clear();
        this._emitStateChanged?.();
        this._refreshSettingTabIfOpen?.();
      }
      return;
    }
    if (ev.event === "daemon.connected") {
      if (this._refreshAssetsOnReconnect && !this._unloaded) {
        this._refreshAssetsOnReconnect = false;
        this._client?.invalidateCache();
        void refreshBaseSnapshotLogged(this, [], "daemon.connected");
      }
      return;
    }
    if (ev.event === "task.updated" && ev.data) {
      if (!this._daemonJobs) {
        this._daemonJobs = new Map();
      }
      const job = ev.data as unknown as DaemonJobDto;
      if (job.job_id) {
        const isActive =
          job.status === "queued" ||
          job.status === "running" ||
          job.status === "cancelling";
        const previous = this._daemonJobs.get(job.job_id);
        const sameTask =
          previous?.status === job.status && previous.kind === job.kind;
        if (isActive) {
          this._daemonJobs.set(job.job_id, job);
          if (job.kind !== "upgrade.heal") {
            this._clearBgAssetRefreshTimer();
          }
        } else {
          this._daemonJobs.delete(job.job_id);
        }
        this.vaultStore?.applyTaskUpdated(
          job as unknown as Record<string, unknown>
        );
        this._emitStateChanged(
          job.item_id ? [job.item_id] : [],
          false,
          sameTask
        );
        if (!sameTask && isActive) {
          if (job.kind === "embed" || job.kind === "embed.model_install") {
            this._settingTab?.refreshLocalEmbedStatus?.();
          } else {
            this._refreshSettingTabIfOpen();
          }
        }
        if (
          job.kind === "runtime.install" ||
          job.kind === "runtime.update" ||
          job.kind === "runtime.repair"
        ) {
          if (!isActive) {
            const termStatus: "succeeded" | "failed" | "cancelled" =
              job.status === "succeeded"
                ? "succeeded"
                : job.status === "cancelled"
                  ? "cancelled"
                  : "failed";
            (
              this._settingTab as unknown as {
                onDaemonRuntimeJobFinished?: (
                  status: "succeeded" | "failed" | "cancelled",
                  detail?: string
                ) => void;
              } | null
            )?.onDaemonRuntimeJobFinished?.(
              termStatus,
              String(job.error ?? "")
            );
            if (job.status === "succeeded") {
              void refreshBaseSnapshotLogged(
                this,
                [],
                "daemon.runtime-succeeded"
              );
              void this.refreshUpgradePlan?.()
                .then(() => {
                  if (!this._unloaded) this._refreshSettingTabIfOpen?.();
                })
                .catch((err) =>
                  logBackgroundError(this, "refreshUpgradePlan", err)
                );
              void this.refreshVaultHealth?.({ mode: "fast" }).catch(() => {});
              const vb = (
                this.app?.vault?.adapter as unknown as
                  | { basePath?: string }
                  | undefined
              )?.basePath;
              if (vb && !isConfigHydrated()) {
                void this._hydrateConfigMirrors(vb).catch((err) =>
                  logBackgroundError(this, "hydrateConfigMirrors", err)
                );
              }
            }
            this._settingTab?._refreshAllReadModels({ background: true });
            this._refreshSettingTabIfOpen();
          } else {
            this._scheduleThrottledSettingsRefresh();
          }
        } else if (job.kind === "sync") {
          if (isActive) {
            this._scheduleThrottledSettingsRefresh();
          } else {
            this._refreshSettingTabIfOpen();
          }
        } else if (job.kind === "upgrade.heal") {
          const currentVault = (
            this.app?.vault?.adapter as unknown as
              | { basePath?: string }
              | undefined
          )?.basePath;
          if (
            job.vault &&
            currentVault &&
            !this._sameVaultPath(job.vault, currentVault)
          ) {
            this._refreshSettingTabIfOpen();
            return;
          }
          if (isActive) {
            this._scheduleThrottledSettingsRefresh();
          } else {
            this._bgAssetRefreshInFlight = false;
            this._healResumeAttempted = false;
            const nextVault = this._syncAfterHealVault;
            this._syncAfterHealVault = null;
            void this.refreshUpgradePlan?.();
            this._refreshSettingTabIfOpen();
            if (
              nextVault &&
              job.status === "succeeded" &&
              !this._autoSyncRunning &&
              (!currentVault || this._sameVaultPath(nextVault, currentVault))
            ) {
              this._autoSync(nextVault);
            }
          }
        } else if (
          job.kind === "embed" ||
          job.kind === "embed.model_install" ||
          job.kind === "ocr" ||
          job.kind === "ocr.rebuild_structure" ||
          job.kind === "index" ||
          job.kind === "index.run" ||
          job.kind === "memory"
        ) {
          if (isActive) {
            this._scheduleThrottledSettingsRefresh();
          } else {
            if (
              job.kind === "embed" &&
              job.status === "succeeded" &&
              this._recentDaemonNotices?.some(
                (notice) => notice.id === "job.embed"
              )
            ) {
              this._recordDaemonNotice(
                "job.embed",
                "success",
                t("activity_embed_recovered")
              );
            }
            if (job.kind === "embed" || job.kind === "embed.model_install") {
              if (job.status === "failed") {
                const errDetail = String(job.error ?? "").trim();
                const isZh = getActiveLang() === "zh";
                pfNotify(
                  this,
                  `${isZh ? "语义向量索引失败" : "Vector indexing failed"}: ${
                    errDetail
                      ? formatHumanError(errDetail)
                      : isZh
                        ? "请检查设置 → 解析与检索"
                        : "Check Settings → Parsing & Search"
                  }`,
                  8000
                );
              }
              this._settingTab?.refreshLocalEmbedStatus?.();
              this._refreshLocalActivity?.();
            }
            this._client?.invalidateCache();
            void refreshBaseSnapshotLogged(
              this,
              job.item_id ? [job.item_id] : [],
              "daemon.terminal-job"
            );
            this._settingTab?._refreshAllReadModels({ background: true });
            this._refreshSettingTabIfOpen();
            this._refreshStatusPopoverIfOpen();
            this._floatingOrb?.update();
          }
        }
      }
      return;
    }
    if (ev.event === "notice.push" && ev.data) {
      const nid = String(ev.data.notice_id ?? "");
      const code = String(ev.data.code ?? "");
      const suppressRuntimeInstall = Boolean(
        (
          this._settingTab as unknown as {
            isRuntimeInstallPollingActive?: () => boolean;
          } | null
        )?.isRuntimeInstallPollingActive?.()
      );
      const formatted = formatDaemonNotice(
        {
          notice_id: nid,
          code,
          level: String(ev.data.level ?? "info"),
          title: String(ev.data.title ?? ""),
          detail: String(ev.data.detail ?? ""),
        },
        { suppressRuntimeInstall }
      );
      const rawLevel = String(ev.data.level ?? "info").toLowerCase();
      const activityId = /^job\.(upgrade\.heal|embed)\.(failed|done)$/.test(
        code
      )
        ? code.slice(0, code.lastIndexOf("."))
        : nid;
      if (formatted) {
        this._recordDaemonNotice(
          activityId || formatted.message,
          rawLevel,
          formatted.message
        );
        if (rawLevel === "error" || code === "runtime.install.done") {
          pfNotify(this, formatted.message, formatted.durationMs);
        }
      }
      if (nid) {
        void this._client?.daemonAckNotice(nid).catch(() => undefined);
      }
      this._settingTab?._refreshAllReadModels({
        background: true,
        silent: true,
      });
      return;
    }
    if (ev.event === "storage.updated" || ev.event === "vault.delta") {
      if (ev.data && typeof ev.data === "object") {
        this.vaultStore?.applySnapshot(ev.data);
      }
      const ws = this.app?.workspace as unknown as {
        trigger?: (name: string, data?: unknown) => void;
      };
      ws?.trigger?.("paperforge:storage-updated", ev.data);
      ws?.trigger?.("paperforge:vault-delta", ev.data);
      return;
    }
    if (
      ev.event === "storage.op.progress" ||
      ev.event === "activity.progress"
    ) {
      if (ev.data && typeof ev.data === "object") {
        this.vaultStore?.applyProgress(ev.data);
      }
      this._updateStatusBar?.();
      const ws = this.app?.workspace as unknown as {
        trigger?: (name: string, data?: unknown) => void;
      };
      ws?.trigger?.("paperforge:storage-op-progress", ev.data);
      return;
    }
    if (ev.event === "activity.settled") {
      if (ev.data && typeof ev.data === "object") {
        this.vaultStore?.applySettled(ev.data);
      }
      this._updateStatusBar?.();
      const ws = this.app?.workspace as unknown as {
        trigger?: (name: string, data?: unknown) => void;
      };
      ws?.trigger?.("paperforge:activity-settled", ev.data);
      return;
    }
    if (ev.event === "state.changed") {
      const seq = ev.data?.seq;
      if (
        typeof seq === "number" &&
        Number.isFinite(seq) &&
        seq >= 0 &&
        seq !== this._lastStateSeq
      ) {
        const pending = this._pendingStateSeq;
        this._pendingStateSeq = pending === null ? seq : Math.max(pending, seq);
        const hint = this._readStateSeqHint();
        const keys = hint && hint.seq === seq ? hint.changedKeys : [];
        void refreshBaseSnapshotLogged(this, keys, "daemon.state.changed");
      }
      void this.refreshAgentPresence({ minIntervalMs: 3000 });
    }
  }

  getUpgradePlanCache(): VaultUpgradePlanDto | null {
    return this._upgradePlanCache;
  }

  isUpgradeBannerDismissed(): boolean {
    return this._upgradeBannerDismissedForSession;
  }

  dismissUpgradeBannerForSession(): void {
    this._upgradeBannerDismissedForSession = true;
    this._emitStateChanged();
  }

  private _sameVaultPath(a?: string, b?: string): boolean {
    if (!a || !b) return false;
    const norm = (p: string): string => {
      const resolved = path.resolve(p).replace(/[\\/]+$/, "");
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    };
    return norm(a) === norm(b);
  }

  getVaultHealth():
    | import("./client/paperforge-client").VaultHealthScanDto
    | null {
    return this._vaultHealthCache;
  }

  setVaultHealthCache(
    report: import("./client/paperforge-client").VaultHealthScanDto | null
  ): void {
    this._vaultHealthCache = report;
    if (report) {
      this._vaultHealthError = null;
    }
    this._emitStateChanged();
  }

  getVaultHealthError(): { code?: string; message: string } | null {
    return this._vaultHealthError;
  }

  async refreshVaultHealth(opts?: {
    mode?: "fast" | "deep";
  }): Promise<import("./client/paperforge-client").VaultHealthScanDto | null> {
    if (this._unloaded) return this._vaultHealthCache;
    try {
      const cli = this.getClient();
      const report = await cli.vaultHealthScan({
        mode: opts?.mode ?? "fast",
      });
      if (report) {
        this._vaultHealthCache = report;
        this._vaultHealthError = null;
        this._emitStateChanged();
        if ((opts?.mode ?? "fast") === "fast") {
          void this._maybeRunQuietButlerAutoHeal(report);
        }
        return report;
      }
      this._vaultHealthError = cli.getLastVaultHealthError?.() ?? {
        message: "Health check returned no data",
      };
      this._emitStateChanged();
      return null;
    } catch (err) {
      this._vaultHealthError = {
        message: err instanceof Error ? err.message : String(err ?? ""),
      };
      this._emitStateChanged();
      return null;
    }
  }

  private _hasQuietButlerBarrier(): boolean {
    const planProv = this._upgradePlanCache?.provenance;
    const planManifest = this._upgradePlanCache?.manifest_state;
    return Boolean(
      this._daemonUpdating ||
      this.isRuntimeUpdating() ||
      this.isHealing() ||
      this.isSyncing() ||
      this._hasForegroundDaemonJob() ||
      this._hasActiveBackgroundWork() ||
      this._upgradeModalOpen ||
      planProv?.needs_upgrade === true ||
      planManifest?.heavy_cutover_pending === true ||
      planManifest?.heal_pending === true
    );
  }

  private async _maybeRunQuietButlerAutoHeal(
    report: import("./client/paperforge-client").VaultHealthScanDto | null
  ): Promise<void> {
    if (this._quietButlerAutoHealDone || this._unloaded || !report) return;
    if (report.blocked_reason || this._hasQuietButlerBarrier()) return;
    const safeIds = selectQuietButlerCheckIds(report);
    if (safeIds.length === 0) {
      this._quietButlerAutoHealDone = true;
      return;
    }
    const cli = this.getClient();
    if (typeof cli?.vaultHealthApply !== "function") return;
    this._quietButlerAutoHealDone = true;
    try {
      const res = await cli.vaultHealthApply({
        checkIds: safeIds,
        confirmTier2: false,
      });
      if (this._unloaded) return;
      if (res?.ok && Array.isArray(res.applied) && res.applied.length > 0) {
        await this.refreshVaultHealth({ mode: "fast" });
      }
    } catch (err) {
      console.debug("[PaperForge] Quiet Butler auto-heal skipped:", err);
    }
  }

  async refreshUpgradePlan(opts?: {
    full?: boolean;
  }): Promise<VaultUpgradePlanDto | null> {
    if (this.isRuntimeUpdating() || this.isDaemonUpdating()) {
      return this._upgradePlanCache;
    }
    if (!opts?.full && this._upgradePlanInFlight) {
      return this._upgradePlanInFlight;
    }
    let run!: Promise<VaultUpgradePlanDto | null>;
    run = (async (): Promise<VaultUpgradePlanDto | null> => {
      try {
        const plan = await this.getClient().vaultUpgradePlan(
          opts?.full ? undefined : { fast: true }
        );
        this._upgradePlanCache = plan;
        this._upgradePlanLoaded = true;
        this._emitStateChanged();
        const vaultBase = (
          this.app?.vault?.adapter as unknown as
            | { basePath?: string }
            | undefined
        )?.basePath;
        if (
          plan?.provenance?.needs_upgrade === false &&
          !plan.manifest_state?.heavy_cutover_pending &&
          vaultBase &&
          !this._unloaded
        ) {
          if (
            plan.manifest_state?.heal_pending === true &&
            !this.isHealing() &&
            !this._healResumeAttempted &&
            (this._healResumeAttempts ?? 0) < 3
          ) {
            this._healResumeAttempted = true;
            this._healResumeAttempts = (this._healResumeAttempts ?? 0) + 1;
            this._syncAfterHealVault = vaultBase;
            void this.getClient()
              .daemonSubmitJob("upgrade.heal", { backfillOcr: true })
              .then(async (sub) => {
                if (!sub?.accepted) {
                  this._syncAfterHealVault = null;
                  await this.getClient().vaultUpgradeHeal({
                    backfillOcr: true,
                  });
                  await this.refreshUpgradePlan({ full: true });
                }
              })
              .catch(() => {
                this._syncAfterHealVault = null;
                this._healResumeAttempted = false;
              });
          } else if (
            plan.manifest_state?.heal_pending !== true &&
            plan.manifest_state?.post_upgrade_sync_pending === true &&
            !this.isHealing() &&
            !this._autoSyncRunning &&
            !this._postUpgradeSyncAttempted &&
            this.settings?.autoSyncEnabled !== false
          ) {
            this._postUpgradeSyncAttempted = true;
            this._maybeAutoSync(vaultBase);
          } else if (
            plan.manifest_state?.heal_pending !== true &&
            plan.manifest_state?.ocr_page_cache_audit_pending === true &&
            !this.isHealing() &&
            !this._pageCacheAuditAttempted
          ) {
            this._pageCacheAuditAttempted = true;
            const client = this.getClient();
            void client
              .daemonSubmitJob("upgrade.heal", {
                argv: [
                  "upgrade",
                  "--heal",
                  "--page-cache-audit-only",
                  "--json",
                ],
              })
              .then(async (sub) => {
                if (sub?.reason === "rpc_unavailable") {
                  await client.vaultUpgradeHeal({ pageCacheAuditOnly: true });
                  await this.refreshUpgradePlan({ full: true });
                }
              })
              .catch((err) =>
                logBackgroundError(this, "vaultUpgradeHeal", err)
              );
          } else if (
            plan.manifest_state?.heal_pending !== true &&
            !this.isHealing() &&
            !this._autoSyncRunning
          ) {
            const staleLocalCount = this._countStaleLocalOcrAssets(plan);
            if (staleLocalCount > 0) {
              this._scheduleBgAssetRefresh(
                staleLocalCount,
                this._bgAssetRefreshHasRun ? 15000 : 0
              );
            } else {
              this._bgAssetRefreshStopped = true;
              this._clearBgAssetRefreshTimer();
            }
          }
        }
        return plan;
      } catch {
        return this._upgradePlanCache;
      } finally {
        if (this._upgradePlanInFlight === run) {
          this._upgradePlanInFlight = null;
        }
      }
    })();
    this._upgradePlanInFlight = run;
    return run;
  }

  private _clearBgAssetRefreshTimer(): void {
    if (this._bgAssetRefreshTimer) {
      clearTimeout(this._bgAssetRefreshTimer);
      this._bgAssetRefreshTimer = null;
    }
  }

  private _hasForegroundDaemonJob(): boolean {
    if (this._autoSyncRunning || this.isHealing()) return true;
    for (const dj of this._daemonJobs?.values() ?? []) {
      if (
        (dj.status === "running" ||
          dj.status === "queued" ||
          dj.status === "cancelling") &&
        dj.kind !== "upgrade.heal"
      ) {
        return true;
      }
    }
    return false;
  }

  private _countStaleLocalOcrAssets(
    plan:
      | {
          fast_summary?: boolean;
          summary?: {
            ocr_atoms?: {
              total?: number;
              current?: number;
              backfill_from_result_json?: number;
            };
          };
        }
      | null
      | undefined
  ): number {
    if (plan?.fast_summary === true) return 0;
    const atoms = plan?.summary?.ocr_atoms;
    if (!atoms) return 0;
    const backfill = Math.max(0, Number(atoms.backfill_from_result_json ?? 0));
    const versionLag = Math.max(
      0,
      Number(atoms.total ?? 0) - Number(atoms.current ?? 0)
    );
    return Math.max(backfill, versionLag);
  }

  private _scheduleBgAssetRefresh(staleCount: number, delayMs = 15000): void {
    if (staleCount <= 0) {
      this._bgAssetRefreshStopped = true;
      this._clearBgAssetRefreshTimer();
      return;
    }
    if (
      this._unloaded ||
      this._bgAssetRefreshStopped ||
      this._bgAssetRefreshInFlight ||
      this._hasForegroundDaemonJob()
    ) {
      return;
    }
    if (
      this._bgAssetRefreshLastStaleCount !== null &&
      staleCount >= this._bgAssetRefreshLastStaleCount
    ) {
      this._bgAssetRefreshStallCount += 1;
      if (this._bgAssetRefreshStallCount >= 2) {
        this._bgAssetRefreshStopped = true;
        this._clearBgAssetRefreshTimer();
        return;
      }
    } else {
      this._bgAssetRefreshStallCount = 0;
    }
    this._bgAssetRefreshLastStaleCount = staleCount;
    this._clearBgAssetRefreshTimer();
    this._bgAssetRefreshTimer = setTimeout(
      () => {
        this._bgAssetRefreshTimer = null;
        if (
          this._unloaded ||
          this._bgAssetRefreshStopped ||
          this._bgAssetRefreshInFlight ||
          this._hasForegroundDaemonJob()
        ) {
          return;
        }
        this._bgAssetRefreshHasRun = true;
        this._bgAssetRefreshInFlight = true;
        void this.getClient()
          .daemonSubmitJob("upgrade.heal", {
            argv: ["upgrade", "--refresh-assets", "--limit", "5", "--json"],
          })
          .then((sub) => {
            if (!sub?.accepted) {
              this._bgAssetRefreshInFlight = false;
            }
          })
          .catch(() => {
            this._bgAssetRefreshInFlight = false;
          });
      },
      Math.max(0, delayMs)
    );
  }

  /** Bidirectionally reconcile cached daemon jobs against live daemon.health (prune zombies + restore live backend jobs after reconnect). */
  async reconcileDaemonJobs(): Promise<void> {
    if (this._daemonUpdating) {
      return;
    }
    if (!this._daemonJobs) {
      this._daemonJobs = new Map();
    }
    const client =
      this._client ??
      (typeof this.getClient === "function" ? this.getClient() : null);
    if (!client || typeof client.daemonHealth !== "function") {
      return;
    }
    try {
      const health = await client.daemonHealth().catch(() => null);
      const activeList = Array.isArray(health?.active_jobs)
        ? (health.active_jobs as DaemonJobDto[])
        : null;
      if (!activeList) return;
      const liveById = new Map<string, DaemonJobDto>();
      for (const j of activeList) {
        const jid = String(j?.job_id ?? "");
        const st = String(j?.status ?? "");
        if (
          jid &&
          (st === "queued" || st === "running" || st === "cancelling")
        ) {
          liveById.set(jid, j);
        }
      }
      let changed = false;
      for (const [jid, job] of Array.from(this._daemonJobs.entries())) {
        if (liveById.has(jid)) continue;
        if (
          job.kind === "sync" &&
          jid.startsWith("cli_sync_") &&
          this._autoSyncRunning
        ) {
          continue;
        }
        this._daemonJobs.delete(jid);
        changed = true;
      }
      for (const [jid, liveJob] of liveById.entries()) {
        if (!this._daemonJobs.has(jid)) {
          this._daemonJobs.set(jid, liveJob);
          changed = true;
        }
      }
      if (changed) {
        this._emitStateChanged();
        this._refreshSettingTabIfOpen();
      }
    } catch {
      // Best-effort reconciliation
    }
  }

  private _hasUnmigratedLegacyLayoutSync(vaultPath: string): boolean {
    try {
      if (!vaultPath) return false;
      const manifestPath = path.join(
        vaultPath,
        ".paperforge",
        "vault-manifest.json"
      );
      if (fs.existsSync(manifestPath)) return false;
      return (
        fs.existsSync(path.join(vaultPath, "System", "PaperForge")) ||
        fs.existsSync(path.join(vaultPath, "99_System", "PaperForge"))
      );
    } catch {
      return false;
    }
  }

  private _buildUpgradeZoteroContext(
    vaultBase: string,
    legacyEngineRelDir?: string | null
  ) {
    let sysDir = "System";
    let resDir = "Resources";
    let litDir = "Literature";
    let cfgZoteroDir = "";
    let explicitSourceModeInConfig = false;
    let cfgRaw: Record<string, unknown> = {};
    try {
      const rawText = fs.readFileSync(
        path.join(vaultBase, "paperforge.json"),
        "utf-8"
      );
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed === "object") {
        cfgRaw = parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore missing or unreadable paperforge.json
    }
    const vc =
      cfgRaw.vault_config && typeof cfgRaw.vault_config === "object"
        ? (cfgRaw.vault_config as Record<string, unknown>)
        : {};
    sysDir = String(vc.system_dir || cfgRaw.system_dir || sysDir);
    resDir = String(vc.resources_dir || cfgRaw.resources_dir || resDir);
    litDir = String(vc.literature_dir || cfgRaw.literature_dir || litDir);
    cfgZoteroDir = String(cfgRaw.zotero_data_dir || "").trim();
    explicitSourceModeInConfig =
      typeof cfgRaw.zotero_source_mode === "string" &&
      cfgRaw.zotero_source_mode.trim().length > 0;

    const exportCandidateDirs = Array.from(
      new Set(
        [
          legacyEngineRelDir
            ? path.join(vaultBase, legacyEngineRelDir, "exports")
            : "",
          sysDir && sysDir !== ".paperforge"
            ? path.join(vaultBase, sysDir, "PaperForge", "exports")
            : "",
          path.join(vaultBase, ".paperforge", "exports"),
          path.join(vaultBase, "System", "PaperForge", "exports"),
        ].filter(Boolean)
      )
    );
    const exportFiles: Array<{ stem: string; managedBySqlite: boolean }> = [];
    for (const expDir of exportCandidateDirs) {
      if (!fs.existsSync(expDir)) continue;
      try {
        for (const ent of fs.readdirSync(expDir, { withFileTypes: true })) {
          if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
          let managedBySqlite = false;
          try {
            const fd = fs.openSync(path.join(expDir, ent.name), "r");
            try {
              const buf = Buffer.alloc(512);
              const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
              const head = buf.toString("utf-8", 0, bytesRead);
              managedBySqlite =
                head.includes('"__managed_by"') &&
                head.includes('"zotero_sqlite"');
            } finally {
              fs.closeSync(fd);
            }
          } catch {
            // Default to false when unreadable
          }
          exportFiles.push({
            stem: ent.name.slice(0, -5),
            managedBySqlite,
          });
        }
      } catch {
        // Ignore directory read error
      }
      if (exportFiles.length > 0) break;
    }

    const literatureFolders: string[] = [];
    const litRoot = path.join(vaultBase, resDir, litDir);
    if (fs.existsSync(litRoot)) {
      try {
        for (const ent of fs.readdirSync(litRoot, { withFileTypes: true })) {
          if (ent.isDirectory()) literatureFolders.push(ent.name);
        }
      } catch {
        // Ignore directory read error
      }
    }

    const { legacyDomainNames, hasManualBbtExports } = collectLegacyDomainNames(
      { exportFiles, literatureFolders }
    );
    const currentSourceMode: "sqlite" | "bbt" =
      (cfgRaw.zotero_source_mode ?? this.settings.zotero_source_mode) === "bbt"
        ? "bbt"
        : "sqlite";
    const currentSelectedCollections = Array.isArray(
      this.settings.zotero_selected_collections
    )
      ? [...this.settings.zotero_selected_collections]
      : [];

    return {
      currentSourceMode,
      currentSelectedCollections,
      zoteroDataDir:
        (this.settings.zotero_data_dir || "").trim() || cfgZoteroDir,
      legacyDomainNames,
      hasManualBbtExports,
      explicitSourceModeInConfig,
      onCommitZoteroConfig: async (choice: {
        zoteroSourceMode: "sqlite" | "bbt";
        zoteroSelectedCollections: string[];
        zoteroDataDir?: string;
      }) => {
        this.settings.zotero_source_mode = choice.zoteroSourceMode;
        this.settings.zotero_selected_collections = [
          ...choice.zoteroSelectedCollections,
        ];
        if (choice.zoteroDataDir && choice.zoteroDataDir.trim()) {
          this.settings.zotero_data_dir = choice.zoteroDataDir.trim();
        }
        await this.saveSettings();
        const client = this.getClient();
        await client.configSet("zotero_source_mode", choice.zoteroSourceMode);
        await client.configSet(
          "zotero_selected_collections",
          JSON.stringify(choice.zoteroSelectedCollections)
        );
        if (choice.zoteroDataDir && choice.zoteroDataDir.trim()) {
          await client.configSet(
            "zotero_data_dir",
            choice.zoteroDataDir.trim()
          );
        }
      },
    };
  }

  async openUpgradeModal(): Promise<void> {
    if (this._upgradeModalOpen) return;
    this._upgradeModalOpen = true;
    const cachedWorkspaces = Number(
      (
        this._upgradePlanCache?.census as
          | { pf_canonical?: { workspaces?: number } }
          | undefined
      )?.pf_canonical?.workspaces ?? 0
    );
    const cachedCleanupCount =
      this._upgradePlanCache?.cleanup_candidates?.length ?? 0;
    const finishingHeavyCutover =
      this._upgradePlanCache?.manifest_state?.heavy_cutover_pending === true;
    let plan = this._upgradePlanCache;
    if (
      !finishingHeavyCutover &&
      (!plan ||
        plan.fast_summary === true ||
        (Boolean(this._hasNativeDaemonReady?.()) &&
          cachedWorkspaces === 0 &&
          cachedCleanupCount === 0))
    ) {
      const loadingToastId = "pf-upgrade-plan-loading";
      pfNotify(this, {
        id: loadingToastId,
        message: t("main_upgrade_plan_loading"),
        durationMs: 0,
      });
      try {
        plan = await this.refreshUpgradePlan({ full: true });
      } finally {
        this.toastQueue?.dismiss?.(loadingToastId);
      }
    }
    if (!plan) {
      this._upgradeModalOpen = false;
      pfNotify(this, t("main_upgrade_plan_unavailable"));
      return;
    }
    const vaultBase = (
      this.app.vault.adapter as unknown as { basePath?: string }
    )?.basePath;
    const zoteroContext =
      vaultBase && !plan.manifest_state?.heavy_cutover_pending
        ? this._buildUpgradeZoteroContext(
            vaultBase,
            plan.provenance?.legacy_engine_dir
          )
        : undefined;
    const modal = new PaperForgeUpgradeModal(this.app, this.getClient(), plan, {
      onClosed: () => {
        this._upgradeModalOpen = false;
      },
      onDismissForSession: () => this.dismissUpgradeBannerForSession(),
      zoteroContext,
      onBeforeHeavyReload: async () => {
        // Do NOT mutate needs_upgrade here: if the heavy quit/reload or
        // finalize below fails or is cancelled, the disk plan is still
        // veteran_legacy and the next refreshUpgradePlan() (which always
        // re-reads daemon state) must be free to say so.
        this.settings.system_dir = ".paperforge";
        await this.saveSettings();
      },
      onUpgraded: async (meta) => {
        if (this._upgradePlanCache?.provenance) {
          this._upgradePlanCache.provenance.needs_upgrade = false;
        }
        this.settings.system_dir = ".paperforge";
        void this.saveSettings().catch(() => undefined);
        if (vaultBase) {
          if (meta?.healSubmitted || this.isHealing()) {
            this._syncAfterHealVault = vaultBase;
          } else {
            this._autoSync(vaultBase);
          }
          void this._hydrateConfigMirrors(vaultBase).catch((err) =>
            logBackgroundError(this, "hydrateConfigMirrors", err)
          );
        }
        this._settingTab?._refreshAllReadModels({ background: true });
        this._settingTab?.display();
        void this.refreshUpgradePlan()
          .then(() => {
            this._settingTab?.display();
          })
          .catch((err) => logBackgroundError(this, "refreshUpgradePlan", err));
        void refreshBaseSnapshotLogged(this, [], "heal.refreshBaseSnapshot");
      },
    });
    try {
      modal.open();
    } catch (err) {
      this._upgradeModalOpen = false;
      throw err;
    }
  }

  /**
   * Small Plugin-owned module-navigation entrypoint (#356 recovery seam).
   * Opens the PaperForge settings tab, then reuses the settings tab's own
   * `_handleCardNavigation` so cards land on the real module detail — never
   * the settings homepage. The private `_settingTab` stays private: Views
   * reach navigation only through this method. No action is dispatched, no
   * build/embedding runs. Returns false when navigation is unavailable so
   * callers show an explicit "unavailable" message instead of silently
   * doing nothing.
   */
  openModuleSettings(module: string): boolean {
    const tab = this._settingTab;
    // this.app.setting is Obsidian-internal (absent from the public App
    // type): narrow through unknown so narrowing, not `any`, governs.
    const settingApp = this.app as unknown as {
      setting?: {
        open?: unknown;
        openTabById?: unknown;
      };
    };
    const setting = settingApp.setting;
    // Obsidian 1.14: Setting.open() crashes when no settings tab has ever
    // been registered (openTabById finds the tab AND parents the modal, so
    // open() must come second). Order: tab → detail → open.
    const openSettings =
      typeof setting?.open === "function"
        ? setting.open.bind(setting)
        : undefined;
    const openTab =
      typeof setting?.openTabById === "function"
        ? (setting.openTabById as (id: string) => void).bind(setting)
        : undefined;
    if (
      !tab ||
      typeof tab._handleCardNavigation !== "function" ||
      !openSettings ||
      !openTab
    ) {
      pfNotify(this, t("main_settings_nav_unavailable"), 6000);
      return false;
    }
    const found = openTab("paperforge");
    tab._handleCardNavigation(module);
    openSettings();
    return found !== null && found !== undefined;
  }

  /** Dashboard recovery entry: open Installation settings and start Setup. */
  openSetupJourney(): boolean {
    const tab = this._settingTab;
    if (!tab || !this.openModuleSettings("installation")) return false;
    tab.openSetupJourney();
    return true;
  }

  /** Diagnostic handle for the console: `app.plugins.plugins.paperforge
   * .getDebugTrace()` prints the client↔backend boundary log (metadata only). */
  getDebugTrace(): string {
    return dumpTrace();
  }

  /** Diagnostic toggle (mirrors the Settings switch; persists the pref). */
  async setDebugTrace(enabled: boolean): Promise<void> {
    this.settings.debug_trace = enabled;
    setTraceEnabled(enabled);
    await this.saveSettings();
  }

  private _resetOcrBatch(total = 0): void {
    this._ocrBatch = {
      total: Math.max(0, Math.trunc(Number(total) || 0)),
      completed: 0,
      failed: 0,
      items: new Map(),
      settled: new Set(),
    };
  }

  private _consumeOcrBatchEvent(event: {
    event?: unknown;
    total?: unknown;
    item_id?: unknown;
    phase?: unknown;
    status?: unknown;
  }): void {
    const kind = String(event.event ?? "");
    if (kind === "start") {
      this._resetOcrBatch(Number(event.total) || 0);
      return;
    }
    if (!this._ocrBatch) this._resetOcrBatch(0);
    const batch = this._ocrBatch!;
    const key = String(event.item_id ?? "").trim();
    if (kind === "progress") {
      if (Number.isFinite(Number(event.total)) && Number(event.total) > 0) {
        batch.total = Math.trunc(Number(event.total));
      }
      if (key && !batch.settled.has(key) && !batch.items.has(key)) {
        batch.items.set(key, { key, phase: "working", startedAt: Date.now() });
      }
      return;
    }
    if (kind === "phase") {
      const phase = String(event.phase ?? "").trim();
      if (
        !key ||
        !phase ||
        phase === "ocr" ||
        phase === "render" ||
        batch.settled.has(key)
      ) {
        return;
      }
      const existing = batch.items.get(key);
      batch.items.set(key, {
        key,
        phase,
        startedAt: existing?.startedAt ?? Date.now(),
      });
      return;
    }
    if (kind === "item_result") {
      if (!key || batch.settled.has(key)) return;
      batch.settled.add(key);
      const status = String(event.status ?? "")
        .trim()
        .toLowerCase();
      const failed = ![
        "succeeded",
        "noop",
        "skipped",
        "done",
        "done_degraded",
        "ok",
      ].includes(status);
      if (failed) batch.failed += 1;
      else batch.completed += 1;
      const existing = batch.items.get(key);
      batch.items.set(key, {
        key,
        phase: failed ? "failed" : "done",
        startedAt: existing?.startedAt ?? Date.now(),
      });
    }
  }

  private _ocrBatchSummary(): ActivityOcrBatchSummary | undefined {
    return summarizeOcrBatch(this._ocrBatch, this._ocrProgress?.total ?? 0);
  }

  /** One user-facing OCR run path for Settings, Dashboard, and commands. */
  async requestOcrRun(
    scopeOrSkipConfirm: ActionScope | { kind: "pending" } | boolean = {
      kind: "all",
    }
  ): Promise<void> {
    if (this.getClient().isOperationActive()) {
      pfNotify(this, t("ocr_already_running"));
      return;
    }
    const skipConfirm =
      typeof scopeOrSkipConfirm === "boolean" ? scopeOrSkipConfirm : false;
    const rawScope: ActionScope | { kind: "pending" } =
      typeof scopeOrSkipConfirm === "boolean"
        ? { kind: "all" }
        : scopeOrSkipConfirm;
    if (
      rawScope.kind === "papers" &&
      rawScope.keys?.some((key) => !key.trim())
    ) {
      pfNotify(this, t("ocr_scope_empty"));
      return;
    }
    let snapshot: ActionScope;
    if (rawScope.kind === "pending") {
      // G-P1-4: Companion Sidebar invokes requestOcrRun({ kind: "pending" }).
      // Resolve all papers with PDF whose OCR is not yet done (or fall back to
      // whole-library OCR scope if snapshot/stats are unavailable).
      const pendingKeys: string[] = [];
      const seen = new Set<string>();
      const snapRows = this._baseSnapshotCache?.rows;
      let inspected = false;
      if (snapRows && Object.keys(snapRows).length > 0) {
        inspected = true;
        for (const [k, row] of Object.entries(snapRows)) {
          const key = String(row?.zotero_key || k || "").trim();
          const st = String(row?.ocr_status || "").toLowerCase();
          if (
            key &&
            !seen.has(key) &&
            row?.has_pdf !== false &&
            st !== "done" &&
            st !== "done_degraded" &&
            st !== "no_pdf"
          ) {
            seen.add(key);
            pendingKeys.push(key);
          }
        }
      } else {
        try {
          const data = await this.getClient().dashboardStats();
          if (Array.isArray(data?.items)) {
            inspected = true;
            for (const item of data.items as Array<{
              zotero_key?: string;
              key?: string;
              has_pdf?: boolean;
              ocr_status?: string;
            }>) {
              const key = String(item?.zotero_key || item?.key || "").trim();
              const st = String(item?.ocr_status || "").toLowerCase();
              if (
                key &&
                !seen.has(key) &&
                item?.has_pdf !== false &&
                st !== "done" &&
                st !== "done_degraded" &&
                st !== "no_pdf"
              ) {
                seen.add(key);
                pendingKeys.push(key);
              }
            }
          }
        } catch {
          // Fall through to { kind: "all" } when stats cannot be read
        }
      }
      if (pendingKeys.length > 0) {
        snapshot = { kind: "papers", keys: pendingKeys };
      } else if (inspected) {
        pfNotify(
          this,
          getActiveLang() === "zh"
            ? "当前没有待解析的 PDF 论文。"
            : "No pending PDF papers to parse.",
          4000
        );
        return;
      } else {
        snapshot = { kind: "all" };
      }
    } else if (rawScope.kind === "papers") {
      snapshot = {
        kind: "papers",
        keys: [
          ...new Set(
            (rawScope.keys ?? []).map((key) => key.trim()).filter(Boolean)
          ),
        ],
      };
    } else {
      snapshot = { kind: rawScope.kind };
    }
    if (
      snapshot.kind !== "all" &&
      (snapshot.kind !== "papers" || !snapshot.keys?.length)
    ) {
      pfNotify(this, t("ocr_scope_empty"));
      return;
    }
    let scopeLabel =
      snapshot.kind === "papers"
        ? `${t("ocr_scope_papers")} (${snapshot.keys!.length}): ${snapshot.keys!.slice(0, 8).join(", ")}${snapshot.keys!.length > 8 ? "…" : ""}`
        : "";
    let checkedCount = -1;
    if (snapshot.kind === "all") {
      try {
        const data = await this.getClient().dashboardStats();
        if (!Array.isArray(data.items))
          throw new Error("Library impact unavailable");
        checkedCount = data.items.filter(
          (item: any) => item?.do_ocr === true
        ).length;
        scopeLabel =
          checkedCount > 0
            ? `${t("ocr_scope_all")} (${data.items.length}, ${checkedCount} do_ocr)`
            : `${t("ocr_scope_all")} (${data.items.length}) — ${t("ocr_scope_all_unselected_warn")}`;
      } catch {
        pfNotify(this, t("ocr_scope_unavailable"));
        return;
      }
    }

    const start = () => {
      if (this.getClient().isOperationActive()) {
        pfNotify(this, t("ocr_already_running"));
        return;
      }
      this._ocrRunning = true;
      this._indexRunLocal = false;
      this._ocrProgress = { current: 0, total: 0, key: "" };
      this._ocrBatch = null;
      (this._activeIndexBatchKeys ??= new Set()).clear();
      if (snapshot.kind === "papers" && Array.isArray(snapshot.keys)) {
        for (const k of snapshot.keys) {
          if (k) this._activeIndexBatchKeys.add(k);
        }
      }
      this._refreshSettingTabIfOpen();
      this._emitStateChanged();
      void (async () => {
        // Ticket 07 step 3: the shared client owns the OCR run — the same
        // canonical `ocr.run` action, #137 NDJSON progress, availability
        // gating, and cooperative Stop that the OCR Workspace uses. No
        // second argv assembly, no second child-process owner.
        const request: ActionRequest = {
          action_id: "ocr.run",
          scope: snapshot,
          confirm: "ocr.run",
        };
        let sawCancelled = false;
        const succeededKeys: string[] = [];
        const failedKeys: string[] = [];
        const result = await this.getClient().runAction(request, {
          onEvent: (event) => {
            if (event.event === "cancelled") sawCancelled = true;
            this._consumeOcrBatchEvent(event);
            if (
              event.event === "start" ||
              event.event === "phase" ||
              event.event === "progress" ||
              event.event === "item_result"
            ) {
              const rawPct = Number(
                (event as { progress_pct?: unknown }).progress_pct
              );
              this._ocrProgress = {
                current: Number(event.current ?? this._ocrProgress.current),
                total: Number(event.total ?? this._ocrProgress.total),
                key: String(event.item_id ?? this._ocrProgress.key),
                progressPct: Number.isFinite(rawPct)
                  ? rawPct
                  : this._ocrProgress.progressPct,
              };
              if (event.event === "item_result") {
                const itemKey = String(event.item_id ?? "").trim();
                if (itemKey) this._activeIndexBatchKeys?.delete(itemKey);
                const isItemOk =
                  event.status === "succeeded" ||
                  event.status === "noop" ||
                  event.status === "skipped" ||
                  event.status === "done" ||
                  event.status === "done_degraded" ||
                  event.status === "ok";
                if (isItemOk && itemKey) {
                  succeededKeys.push(itemKey);
                } else if (!isItemOk && itemKey) {
                  failedKeys.push(itemKey);
                }
              }
              this._scheduleThrottledSettingsRefresh();
              this._emitStateChanged(
                this._ocrProgress.key ? [this._ocrProgress.key] : [],
                false,
                true
              );
            }
          },
        });
        const ocrData = (
          result.payload as { data?: Record<string, unknown> } | null
        )?.data;
        const payloadKeysRaw =
          ocrData && typeof ocrData === "object"
            ? Array.isArray(ocrData.succeeded)
              ? ocrData.succeeded
              : Array.isArray(ocrData.changed_keys)
                ? ocrData.changed_keys
                : []
            : [];
        const payloadKeys = payloadKeysRaw
          .map((k) => (typeof k === "string" ? k.trim() : ""))
          .filter(Boolean);
        const failedKeySet = new Set(failedKeys.filter(Boolean));
        if (ocrData && Array.isArray(ocrData.failed)) {
          for (const item of ocrData.failed as Array<{
            key?: unknown;
            item_id?: unknown;
          }>) {
            const fk = String(item?.key ?? item?.item_id ?? "").trim();
            if (fk) failedKeySet.add(fk);
          }
        }
        const partialSucceeded = [
          ...new Set([...succeededKeys, ...payloadKeys]),
        ].filter((k) => !failedKeySet.has(k));
        const embedTargets = result.ok
          ? partialSucceeded.length > 0
            ? partialSucceeded
            : snapshot.kind === "papers"
              ? (snapshot.keys ?? [])
              : []
          : partialSucceeded;
        const daemonTriggeredEmbed = Boolean(
          ocrData?.auto_embed_triggered === true ||
          (typeof ocrData?.embed_job_id === "string" &&
            ocrData.embed_job_id.trim())
        );
        if (result.ok) {
          if (embedTargets.length === 0) {
            pfNotify(this, t("ocr_run_complete"));
          }
        } else if (result.cancelled || sawCancelled) {
          pfNotify(this, t("ocr_stopped_notice"));
        } else {
          const payload = result.payload as Record<string, unknown> | null;
          const payloadError = payload?.error as
            | { message?: unknown }
            | undefined;
          const failedList = Array.isArray(
            (payload?.data as { failed?: unknown } | undefined)?.failed
          )
            ? (payload?.data as { failed: Array<{ error?: unknown }> }).failed
            : [];
          const firstItemErr = failedList
            .map((f) => (typeof f?.error === "string" ? f.error.trim() : ""))
            .find(Boolean);
          const payloadReason =
            (typeof payloadError?.message === "string" &&
              payloadError.message.trim()) ||
            firstItemErr ||
            (typeof payload?.availability_reason === "string" &&
              payload.availability_reason.trim()) ||
            "";
          const detail =
            (payloadReason ? formatHumanError(payloadReason) : "") ||
            failedKeys.filter(Boolean).join(", ") ||
            formatHumanError(
              `exit code ${result.exitCode}`,
              "ocr_error_notice"
            );
          pfNotify(this, t("ocr_failed_notice") + ": " + detail, 8000);
        }
        this._ocrRunning = false;
        this._indexRunLocal = false;
        this._ocrBatch = null;
        (this._activeIndexBatchKeys ??= new Set()).clear();
        this._emitStateChanged();
        this._refreshSettingTabIfOpen();
        if (embedTargets.length > 0) {
          void this._chainEmbedAfterOcr(embedTargets, {
            alreadyTriggeredByDaemon: daemonTriggeredEmbed,
            suppressCompleteNotice: !result.ok,
          });
        } else if (result.ok) {
          void this.getClient()
            .daemonTriggerAutoEmbed?.()
            .catch(() => false);
        }
        const vaultPath = (this.app.vault.adapter as any).basePath as string;
        this._autoSync(vaultPath);
      })().catch((error: Error) => {
        this._ocrRunning = false;
        this._indexRunLocal = false;
        this._ocrBatch = null;
        (this._activeIndexBatchKeys ??= new Set()).clear();
        this._emitStateChanged();
        pfNotify(
          this,
          t("ocr_failed_notice") +
            ": " +
            formatHumanError(error, "ocr_error_notice"),
          8000
        );
        this._refreshSettingTabIfOpen();
      });
    };

    if (skipConfirm && (snapshot.kind !== "all" || checkedCount > 0)) {
      start();
      return;
    }

    new PaperForgeConfirmModal(
      this.app,
      {
        title: t("ocr_run_confirm_title"),
        effectLabel: `${scopeLabel}. ${t("ocr_run_confirm_body")}`,
        confirmLabel: t("ocr_run_confirm_title"),
        cancelLabel: t("maintenance_confirm_cancel"),
      },
      start
    ).open();
  }

  private _isBenignEmbedConflictReason(raw: unknown): boolean {
    const s = String(raw ?? "")
      .trim()
      .toLowerCase();
    if (!s) return false;
    return (
      s.includes("pipeline_job_conflict") ||
      s.includes("already_running") ||
      s.includes("already_active") ||
      s.includes("job_conflict") ||
      s.includes("coalesced") ||
      s.includes("duplicate")
    );
  }

  /**
   * Explicitly chain a targeted `embed build --keys ...` daemon job right after
   * OCR completes. Targeted jobs bypass background auto-embed pause/500-paper
   * safety caps so a user clicking "解析全文" always transitions cleanly from
   * OCR -> 建向量中 -> 已索引 instead of stalling silently at 已 OCR.
   */
  private async _chainEmbedAfterOcr(
    keys: string[],
    opts?: {
      alreadyTriggeredByDaemon?: boolean;
      suppressCompleteNotice?: boolean;
    }
  ): Promise<boolean> {
    const clean = [
      ...new Set(keys.map((k) => String(k || "").trim()).filter(Boolean)),
    ];
    if (clean.length === 0) return false;
    const client = this.getClient();
    const isZh = getActiveLang() === "zh";
    const daemonEmbedActive = Array.from(this._daemonJobs?.values() ?? []).some(
      (dj) =>
        (dj.kind === "embed" || dj.kind === "embed.model_install") &&
        !["succeeded", "failed", "cancelled"].includes(String(dj.status ?? ""))
    );
    if (opts?.alreadyTriggeredByDaemon || daemonEmbedActive) {
      this._emitStateChanged(clean);
      if (!opts?.suppressCompleteNotice) {
        pfNotify(
          this,
          isZh
            ? `全文解析已完成，后台正在为 ${clean.length} 篇文献建立语义向量索引…`
            : `Fulltext parsed — semantic vector indexing is running for ${clean.length} paper(s)…`,
          4000
        );
      }
      return true;
    }
    if (typeof client.daemonSubmitJob !== "function") {
      if (!opts?.suppressCompleteNotice) {
        pfNotify(this, t("ocr_run_complete"));
      }
      void client.daemonTriggerAutoEmbed?.().catch(() => false);
      return false;
    }
    const embedArgv = ["embed", "build"];
    for (const k of clean) {
      embedArgv.push("--keys", k);
    }
    try {
      const res = await client.daemonSubmitJob("embed", {
        argv: embedArgv,
        priorityKey: clean[0],
      });
      if (res?.accepted) {
        if (res.job?.job_id) {
          this._daemonJobs.set(res.job.job_id, res.job);
        }
        this._emitStateChanged(clean);
        pfNotify(
          this,
          isZh
            ? `全文解析已完成，正在为 ${clean.length} 篇文献建立语义向量索引…`
            : `Fulltext parsed — building semantic vectors for ${clean.length} paper(s)…`,
          4000
        );
        return true;
      }
      const resRec = res as {
        error?: unknown;
        reason?: unknown;
        code?: unknown;
        coalesced?: unknown;
      } | null;
      const reason = String(
        resRec?.error ?? resRec?.reason ?? resRec?.code ?? ""
      ).trim();
      if (
        resRec?.coalesced === true ||
        this._isBenignEmbedConflictReason(reason) ||
        this._isBenignEmbedConflictReason(resRec?.reason) ||
        this._isBenignEmbedConflictReason(resRec?.code)
      ) {
        this._emitStateChanged(clean);
        pfNotify(
          this,
          isZh
            ? `全文解析已完成，语义向量任务已在后台合并运行`
            : `Fulltext parsed — semantic vector indexing is already running in the background`,
          4000
        );
        return true;
      }
      pfNotify(
        this,
        isZh
          ? `全文解析已完成，但语义向量索引未自动启动${reason ? `（${formatHumanError(reason)}）` : ""}，可点击「补全向量」重试`
          : `Fulltext parsed, but vector indexing did not start${reason ? ` (${formatHumanError(reason)})` : ""} — click Build Vectors to retry`,
        6500
      );
      return true;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err ?? "");
      if (this._isBenignEmbedConflictReason(errMsg)) {
        this._emitStateChanged(clean);
        pfNotify(
          this,
          isZh
            ? `全文解析已完成，语义向量任务已在后台合并运行`
            : `Fulltext parsed — semantic vector indexing is already running in the background`,
          4000
        );
        return true;
      }
      pfNotify(
        this,
        isZh
          ? `全文解析已完成，但语义向量索引提交失败：${formatHumanError(err)}`
          : `Fulltext parsed, but vector indexing failed to queue: ${formatHumanError(err)}`,
        6500
      );
      return true;
    }
  }

  /** Unified incremental index run path via native Rust OCR -> Memory -> Auto-Embed pipeline. */
  async requestIndexRun(
    scope:
      | (ActionScope & { force?: boolean })
      | {
          kind?: ActionScope["kind"] | "pending";
          keys?: string[];
          force?: boolean;
        } = {
      kind: "all",
    }
  ): Promise<void> {
    if (this.getClient().isOperationActive()) {
      pfNotify(this, t("ocr_already_running"));
      return;
    }
    const force = Boolean(scope?.force);
    const isPapersScope =
      scope.kind === "papers" ||
      (!scope.kind && Array.isArray(scope.keys) && scope.keys.length > 0);
    const cleanKeys = isPapersScope
      ? [
          ...new Set(
            (scope.keys ?? []).map((key) => key.trim()).filter(Boolean)
          ),
        ]
      : [];
    if (isPapersScope && cleanKeys.length === 0) {
      pfNotify(this, t("ocr_scope_empty"));
      return;
    }
    const snapshot: ActionScope = isPapersScope
      ? { kind: "papers", keys: cleanKeys }
      : { kind: "all" };

    let planInfo: {
      total_selected: number;
      needs_ocr_keys: string[];
      skip_ocr_keys: string[];
      needs_embed_keys?: string[];
      already_indexed_keys?: string[];
      no_pdf_keys?: string[];
      needs_ocr_pages: number;
      ocr_configured: boolean;
      target_label: string;
      upload_disclosure: string;
      plan_token?: string;
    } | null = null;
    try {
      planInfo = await this.getClient().planIndexRun(
        snapshot.kind === "papers" ? cleanKeys : undefined,
        force ? { force: true } : undefined
      );
    } catch (err) {
      pfNotify(
        this,
        `${t("base_run_selected_index") || "建立索引"}预检失败，已中止：${formatHumanError(err)}`,
        7000
      );
      return;
    }

    const plannedNeedsOcr =
      planInfo && planInfo.needs_ocr_keys.length > 0
        ? planInfo.needs_ocr_keys
        : force && cleanKeys.length > 0
          ? cleanKeys
          : [];

    if (planInfo && plannedNeedsOcr.length > 0 && !planInfo.ocr_configured) {
      pfNotify(
        this,
        t("index_need_ocr_service") ||
          "请先在设置 → 解析与检索 中配置文献解析服务 (OCR)",
        7000
      );
      this.openSettingsControlCenter("ocr_embed");
      return;
    }

    const startIndex = () => {
      if (this.getClient().isOperationActive()) {
        pfNotify(this, t("ocr_already_running"));
        return;
      }
      const targetKeys =
        plannedNeedsOcr.length > 0 ? plannedNeedsOcr : cleanKeys;
      if (!force && planInfo && planInfo.needs_ocr_keys.length === 0) {
        const embedKeys =
          planInfo.skip_ocr_keys.length > 0
            ? planInfo.skip_ocr_keys
            : Array.isArray(planInfo.needs_embed_keys) &&
                planInfo.needs_embed_keys.length > 0
              ? planInfo.needs_embed_keys
              : [];
        if (embedKeys.length === 0) {
          const isZh = getActiveLang() === "zh";
          const noPdfCount = planInfo.no_pdf_keys?.length ?? 0;
          const alreadyIndexedCount =
            planInfo.already_indexed_keys?.length ?? 0;
          if (noPdfCount > 0 && alreadyIndexedCount === 0) {
            pfNotify(
              this,
              isZh
                ? "所选文献无 PDF，请先抓取原文 PDF 后再建立索引"
                : "Selected paper(s) have no PDF — fetch the PDF before indexing",
              5000
            );
          } else if (alreadyIndexedCount > 0) {
            pfNotify(
              this,
              isZh
                ? "所选文献均已完成全文解析与语义向量索引，无需重复处理"
                : "Selected paper(s) are already indexed — nothing to run",
              4000
            );
          } else {
            pfNotify(
              this,
              isZh
                ? "当前没有待解析或待建向量的文献"
                : "No papers currently need OCR or vector indexing",
              4000
            );
          }
          return;
        }
        void (async () => {
          const embedArgv = ["embed", "build"];
          for (const k of embedKeys) {
            if (k && k.trim()) embedArgv.push("--keys", k.trim());
          }
          const client = this.getClient();
          let submitted = false;
          let benignConflict = false;
          let submitErr = "";
          if (typeof client.daemonSubmitJob === "function") {
            try {
              const res = await client.daemonSubmitJob("embed", {
                argv: embedArgv,
                priorityKey: embedKeys[0] || undefined,
              });
              if (res?.accepted) {
                submitted = true;
                if (res.job?.job_id) {
                  this._daemonJobs.set(res.job.job_id, res.job);
                }
              } else {
                const resRec = res as {
                  reason?: unknown;
                  error?: unknown;
                  code?: unknown;
                  coalesced?: unknown;
                } | null;
                submitErr = String(
                  resRec?.error ?? resRec?.reason ?? resRec?.code ?? ""
                );
                if (
                  resRec?.coalesced === true ||
                  this._isBenignEmbedConflictReason(submitErr)
                ) {
                  benignConflict = true;
                  submitted = true;
                }
              }
            } catch (err) {
              const msg =
                err instanceof Error ? err.message : String(err ?? "");
              if (this._isBenignEmbedConflictReason(msg)) {
                benignConflict = true;
                submitted = true;
              } else {
                submitErr = formatHumanError(err);
              }
            }
          } else {
            const ok = await client
              .daemonTriggerAutoEmbed?.()
              .catch(() => false);
            submitted = Boolean(ok);
          }
          this._emitStateChanged(embedKeys);
          this._refreshSettingTabIfOpen();
          if (benignConflict) {
            const isZh = getActiveLang() === "zh";
            pfNotify(
              this,
              isZh
                ? "语义向量任务已在后台运行中"
                : "Semantic vector indexing is already running in the background",
              3500
            );
          } else if (!submitted) {
            const isZh = getActiveLang() === "zh";
            pfNotify(
              this,
              `${isZh ? "语义向量索引启动失败" : "Failed to start vector indexing"}${
                submitErr ? `: ${submitErr}` : ""
              }`,
              7000
            );
          }
        })();
        return;
      }
      this._ocrRunning = true;
      this._indexRunLocal = true;
      this._ocrProgress = {
        current: 0,
        total: Math.max(1, targetKeys.length),
        key: targetKeys[0] || "",
        progressPct: 5,
      };
      this._ocrBatch = null;
      (this._activeIndexBatchKeys ??= new Set()).clear();
      for (const k of targetKeys) {
        if (k) this._activeIndexBatchKeys.add(k);
      }
      this._refreshSettingTabIfOpen();
      this._emitStateChanged(targetKeys);
      void (async () => {
        const dispatchScope: ActionScope =
          targetKeys.length > 0
            ? { kind: "papers", keys: targetKeys }
            : snapshot;
        const succeededKeys: string[] = [];
        const failedKeys: string[] = [];
        const result = await this.getClient().runOcrIndex(dispatchScope, {
          planToken: planInfo?.plan_token,
          ...(force ? { force: true } : {}),
          onEvent: (event) => {
            this._consumeOcrBatchEvent(event);
            if (
              event.event === "start" ||
              event.event === "phase" ||
              event.event === "progress" ||
              event.event === "item_result"
            ) {
              const rawPct = Number(
                (event as { progress_pct?: unknown }).progress_pct
              );
              this._ocrProgress = {
                current: Number(event.current ?? this._ocrProgress.current),
                total: Number(event.total ?? this._ocrProgress.total),
                key: String(event.item_id ?? this._ocrProgress.key),
                progressPct: Number.isFinite(rawPct)
                  ? rawPct
                  : this._ocrProgress.progressPct,
              };
              if (event.event === "item_result") {
                const itemKey = String(event.item_id ?? "").trim();
                if (itemKey) this._activeIndexBatchKeys?.delete(itemKey);
                const st = String(event.status ?? "")
                  .trim()
                  .toLowerCase();
                const isItemOk =
                  st === "succeeded" ||
                  st === "noop" ||
                  st === "skipped" ||
                  st === "done" ||
                  st === "done_degraded" ||
                  st === "ok";
                if (isItemOk && itemKey) {
                  succeededKeys.push(itemKey);
                } else if (!isItemOk && itemKey) {
                  failedKeys.push(itemKey);
                }
              }
              this._scheduleThrottledSettingsRefresh();
              this._emitStateChanged(
                this._ocrProgress.key ? [this._ocrProgress.key] : [],
                false,
                true
              );
            }
          },
        });
        const data = result.payload?.data as
          | Record<string, unknown>
          | undefined;
        const changed =
          data && typeof data === "object"
            ? Array.isArray(data.succeeded)
              ? data.succeeded
              : Array.isArray(data.changed_keys)
                ? data.changed_keys
                : undefined
            : undefined;
        const validChanged = Array.isArray(changed)
          ? changed.filter(
              (k): k is string => typeof k === "string" && k.trim().length > 0
            )
          : [];
        const failedKeySet = new Set(failedKeys.filter(Boolean));
        if (data && Array.isArray(data.failed)) {
          for (const item of data.failed as Array<{
            key?: unknown;
            item_id?: unknown;
          }>) {
            const fk = String(item?.key ?? item?.item_id ?? "").trim();
            if (fk) failedKeySet.add(fk);
          }
        }
        const partialSucceeded = [
          ...new Set([...succeededKeys, ...validChanged]),
        ].filter((k) => !failedKeySet.has(k));
        const skipKeys = Array.isArray(planInfo?.skip_ocr_keys)
          ? planInfo.skip_ocr_keys
          : [];
        const embedTargets = result.ok
          ? [
              ...new Set([
                ...(partialSucceeded.length > 0
                  ? partialSucceeded
                  : targetKeys),
                ...skipKeys,
              ]),
            ]
          : [...new Set([...partialSucceeded, ...skipKeys])];
        const daemonTriggeredEmbed = Boolean(
          data?.auto_embed_triggered === true ||
          (typeof data?.embed_job_id === "string" && data.embed_job_id.trim())
        );
        if (result.ok) {
          if (embedTargets.length === 0) {
            pfNotify(this, t("ocr_run_complete"));
          }
        } else if (result.cancelled) {
          pfNotify(this, t("ocr_stopped_notice"));
        } else {
          const payload = result.payload as Record<string, unknown> | null;
          const payloadErr = payload?.error as
            | { message?: unknown }
            | undefined;
          const detail =
            (typeof payloadErr?.message === "string"
              ? payloadErr.message
              : "") ||
            formatHumanError(
              `exit code ${result.exitCode}`,
              "ocr_error_notice"
            );
          pfNotify(this, `${t("ocr_failed_notice")}: ${detail}`, 8000);
        }
        this._ocrRunning = false;
        this._indexRunLocal = false;
        this._ocrBatch = null;
        (this._activeIndexBatchKeys ??= new Set()).clear();
        this._emitStateChanged();
        this._refreshSettingTabIfOpen();
        if (embedTargets.length > 0) {
          void this._chainEmbedAfterOcr(embedTargets, {
            alreadyTriggeredByDaemon: daemonTriggeredEmbed,
          });
        }
        const refreshKeys = [
          ...new Set([...partialSucceeded, ...failedKeySet]),
        ];
        if (refreshKeys.length > 0) {
          // The worker may publish even when cancelled or partially failed.
          this.getClient().invalidateCache();
          void refreshBaseSnapshotLogged(this, refreshKeys, "ocr.changed-keys");
        }
      })().catch((error: Error) => {
        this._ocrRunning = false;
        this._indexRunLocal = false;
        this._ocrBatch = null;
        (this._activeIndexBatchKeys ??= new Set()).clear();
        this._emitStateChanged();
        pfNotify(
          this,
          `${t("ocr_failed_notice")}: ${formatHumanError(error, "ocr_error_notice")}`,
          8000
        );
        this._refreshSettingTabIfOpen();
      });
    };

    // Execute directly without blocking confirmation modal (user explicitly clicked Index / Build Vectors).
    startIndex();
  }
  private _onBeforeUnload = () => {
    this._client?.shutdownTransport?.(true);
  };

  async onload() {
    this._unloaded = false;
    if (typeof window !== "undefined") {
      window.addEventListener("beforeunload", this._onBeforeUnload);
    }
    await this.loadSettings();
    const adapterAny = this.app?.vault?.adapter as
      | { getBasePath?: () => string; basePath?: string }
      | undefined;
    const loggerVaultPath =
      typeof adapterAny?.getBasePath === "function"
        ? adapterAny.getBasePath()
        : typeof adapterAny?.basePath === "string"
          ? adapterAny.basePath
          : "";
    if (loggerVaultPath) {
      try {
        runtimeLogger.configure({ vaultPath: loggerVaultPath });
      } catch {
        // Ignore logger configure errors in restricted/mock environments
      }
    }
    runtimeLogger.info("plugin", "plugin.load", "PaperForge plugin loaded", {
      meta: { version: this.manifest?.version ?? "unknown" },
    });
    this.applyUiThemeMode();
    const cssWs = (
      this.app as unknown as {
        workspace?: { on?: (name: string, cb: () => void) => unknown };
      }
    )?.workspace;
    if (typeof cssWs?.on === "function") {
      this._cssChangeRef = cssWs.on("css-change", () => {
        if (typeof document !== "undefined") {
          this._triggerThemeSwitchGuard(document);
        }
        for (const win of Array.from(this._popoutWindows)) {
          if (!win.closed) this._triggerThemeSwitchGuard(win.document);
        }
      });
    }
    // Diagnostic boundary trace (metadata only; see client/trace.ts).
    setTraceEnabled(this.settings.debug_trace === true);
    setLanguage(this.app, this.settings.language);

    // (OCR run/redo credential gating is Python-side: the canonical action
    // registry owns availability; the client gates on it — #173/C1.)

    this.registerView(
      VIEW_TYPE_PAPERFORGE,
      (leaf) => new PaperForgeStatusView(leaf)
    );

    this.registerView(
      VIEW_TYPE_PAPERFORGE_PDF,
      (leaf) => new PaperForgePdfView(leaf, this)
    );

    if (process.env.PF_INCLUDE_GALLERY !== "0") {
      this.registerView(
        VIEW_TYPE_UI_GALLERY,
        (leaf) => new PaperForgeGalleryView(leaf, this)
      );
    }

    const regBases = (
      this as unknown as {
        registerBasesView?: (
          viewType: string,
          registration: unknown
        ) => boolean;
      }
    ).registerBasesView;
    if (typeof regBases === "function") {
      regBases.call(this, VIEW_TYPE_PF_BASE_TABLE, {
        name: t("base_view_name") || "PaperForge Library",
        icon: "library",
        factory: (controller: unknown, containerEl: HTMLElement) =>
          new PaperForgeBasesView(controller as any, containerEl, this),
        options: () => [
          {
            type: "group",
            displayName: t("base_opt_group_layout") || "Layout & Density",
            items: [
              {
                key: "row_density",
                type: "dropdown",
                displayName: t("base_opt_density") || "Row density",
                default: "comfortable",
                options: {
                  comfortable: t("base_opt_density_comfortable") || "Standard",
                  compact: t("base_opt_density_compact") || "Compact",
                  spacious: t("base_opt_density_spacious") || "Spacious",
                },
              },
              {
                key: "show_annotations",
                type: "toggle",
                displayName: t("main_base_opt_annotations"),
                default: true,
              },
              {
                key: "show_summary_footer",
                type: "toggle",
                displayName:
                  t("base_opt_summary_footer") || "Show summary footer",
                default: false,
              },
            ],
          },
          {
            type: "group",
            displayName: t("base_opt_group_workbench") || "Workbench & Embed",
            items: [
              {
                key: "show_filter_bar",
                type: "toggle",
                displayName: t("base_opt_show_filter_bar") || "Show filter bar",
                default: true,
              },
              {
                key: "show_checkboxes",
                type: "toggle",
                displayName:
                  t("base_opt_show_checkboxes") ||
                  "Show multi-select checkboxes",
                default: true,
              },
              {
                key: "row_click_action",
                type: "dropdown",
                displayName: t("base_opt_click_action") || "Title click action",
                default: "open_note",
                options: {
                  open_note: t("base_opt_click_note") || "Open note",
                  open_pdf: t("base_opt_click_pdf") || "Open PDF",
                  open_split: t("base_opt_click_split") || "Split PDF & Note",
                },
              },
            ],
          },
        ],
      });
    }

    this.addRibbonIcon(
      PF_ICON_ID,
      t("ribbon_dashboard") || "PaperForge Dashboard",
      () => PaperForgeStatusView.open(this as any)
    );
    this.addRibbonIcon(
      "library",
      t("ribbon_literature_hub") || "PaperForge Literature Hub",
      () => {
        void this.openLiteratureBase();
      }
    );

    // #99 (owner decision): redo is an internal maintenance command, NOT
    // exposed to users. No ribbon, no command — the CLI keeps it.
    this._settingTab = new PaperForgeSettingTab(this.app, this as any);
    this.addSettingTab(this._settingTab);

    this.addCommand({
      id: "paperforge-status-panel",
      name: t("guide_open"),
      callback: () => PaperForgeStatusView.open(this as any),
    });
    this.addCommand({
      id: "paperforge:open-quick-guide",
      name: "打开使用指南",
      callback: () => this.openQuickGuideModal("hub"),
    });
    this.addCommand({
      id: "paperforge:open-release-notes",
      name: "查看版本更新说明",
      callback: () => this.openReleaseNotesModal(),
    });
    this.addCommand({
      id: "paperforge:send-feedback",
      name: "发送反馈与脱敏诊断包",
      callback: () => this.openFeedbackModal("bug", true),
    });
    this.addCommand({
      id: "paperforge-open-literature-base",
      name: t("base_open_hub") || "Open Literature Hub Base",
      callback: () => {
        void this.openLiteratureBase();
      },
    });
    this.addCommand({
      id: "open-inbox-base",
      name:
        getActiveLang() === "zh"
          ? "打开文献收件箱 (Inbox)"
          : "Open Literature Inbox",
      callback: () => {
        void this.openInboxBase();
      },
    });

    const orbToolWs = this.app.workspace as unknown as {
      on?: (
        name: string,
        cb: (payload?: unknown) => void
      ) => import("obsidian").EventRef;
      trigger?: (name: string, ...args: unknown[]) => void;
    };
    if (typeof orbToolWs?.on === "function") {
      this.registerEvent(
        orbToolWs.on("paperforge:open-orb-tool", (rawPayload?: unknown) => {
          const payload =
            rawPayload && typeof rawPayload === "object"
              ? (rawPayload as {
                  tool?: "fetch" | "queue" | "search";
                  missingPdf?: boolean;
                  orgFolderId?: string;
                  prefillQueries?: string[];
                  autoSubmit?: boolean;
                  targetZoteroKey?: string | null;
                })
              : {};
          const tool = payload.tool ?? "fetch";
          if (tool === "fetch" && payload.missingPdf === true) {
            void this.openLiteratureBase({ filter: "missing_pdf" });
            return;
          }
          this._mountFloatingOrb();
          const orb = this._floatingOrb as
            | (PaperForgeFloatingOrb & {
                openFetchForProject?: (
                  orgFolderId?: string | null,
                  prefillQueries?: string[]
                ) => void;
                openTool?: (
                  toolName: "fetch" | "queue" | "search",
                  opts?: {
                    orgFolderId?: string | null;
                    prefillQueries?: string[];
                    autoSubmit?: boolean;
                    targetZoteroKey?: string | null;
                  }
                ) => void;
              })
            | null;
          if (!orb) return;
          if (tool === "fetch") {
            const targetFolder =
              payload.orgFolderId ?? this._activeBaseOrgFolderId;
            if (typeof orb.openTool === "function") {
              orb.openTool("fetch", {
                orgFolderId: targetFolder,
                prefillQueries: payload.prefillQueries,
                autoSubmit: payload.autoSubmit,
                targetZoteroKey: payload.targetZoteroKey,
              });
            } else if (typeof orb.openFetchForProject === "function") {
              orb.openFetchForProject(targetFolder, payload.prefillQueries);
            } else {
              orb.openPopover("fetch");
            }
          } else if (tool === "queue") {
            if (typeof orb.openTool === "function") {
              orb.openTool("queue");
            } else {
              orb.openPopover("queue");
            }
          } else if (tool === "search") {
            if (typeof orb.openTool === "function") {
              orb.openTool("search");
            } else {
              orb.toggleMorphSearch();
            }
          }
        })
      );
    }
    if (process.env.PF_INCLUDE_GALLERY !== "0") {
      this.addCommand({
        id: "open-ui-gallery",
        name: t("cmd_open_ui_gallery") || "Open UI Gallery & Design System",
        callback: () => {
          void this.openUiGallery();
        },
      });
    }
    this.addCommand({
      id: "focus-companion-search",
      name: t("cmd_focus_companion") || "Focus Companion search",
      callback: async () => {
        const view = await PaperForgeStatusView.open(this as any);
        view?._searchInput?.focus();
      },
    });
    this.addCommand({
      id: "open-paper-split-reading",
      name:
        t("cmd_split_reading") ||
        "Open current paper in split PDF and Note view",
      checkCallback: (checking: boolean) => {
        const pdfView = this.app.workspace.getActiveViewOfType?.(
          PaperForgePdfView as any
        ) as PaperForgePdfView | null;
        if (pdfView) {
          const k = String(pdfView.getState?.()?.paperKey ?? "").trim();
          if (k) {
            if (!checking) void this.openPaperSplitReading(k);
            return true;
          }
        }
        const activeFile = this.app.workspace.getActiveFile?.();
        if (activeFile?.path) {
          const cached = this._resolvePaperByPath(activeFile.path);
          if (cached) {
            if (!checking) {
              void this.openPaperSplitReading(
                cached.zotero_key,
                activeFile.path
              );
            }
            return true;
          }
          if (!checking) {
            void this.getClient()
              .resolvePaperContext(activeFile.path)
              .then((ctx) => {
                if (ctx?.kind === "paper" && ctx.zotero_key) {
                  return this.openPaperSplitReading(
                    ctx.zotero_key,
                    activeFile.path
                  );
                }
                pfNotify(
                  this,
                  t("paper_note_missing") || "No active paper selected."
                );
              })
              .catch(() => {
                pfNotify(
                  this,
                  t("paper_note_missing") || "No active paper selected."
                );
              });
          }
          return true;
        }
        return false;
      },
    });

    (
      this.app.workspace as unknown as {
        registerHoverLinkSource?: (
          id: string,
          info: { display: string; defaultMod?: boolean }
        ) => void;
      }
    )?.registerHoverLinkSource?.("paperforge", {
      display: "PaperForge",
      defaultMod: true,
    });

    if (typeof document !== "undefined") {
      if (document.body) {
        this.toastQueue.mount(document.body);
      }
      this.registerDomEvent(
        document,
        "keydown",
        this._onLayerStackKeyDown,
        true
      );
    }

    this.registerDomEvent(
      document,
      "click",
      (evt: MouseEvent) => {
        // Keep a variable declaration before the call so eslint-plugin-obsidianmd@0.4.x no-sample-code doesn't crash on bare CallExpression
        const baseSnapshot = this._baseSnapshotCache ?? null;
        tryHandleExternalPdfLinkClick(evt, {
          app: this.app,
          baseSnapshot,
          openPaperPdf: (paperKey: string) => this.openPaperPdf(paperKey),
        });
      },
      true
    );

    for (const a of ACTIONS) {
      // #99 (owner decision): redo is internal-only — never a user command.
      if (a.id === "paperforge-ocr-redo") continue;
      this.addCommand({
        id: a.id,
        name: a.title,
        callback: async () => {
          if (a.id === "paperforge-ocr") {
            this.requestOcrRun();
            return;
          }
          if (a.disabled) {
            pfNotify(this, a.disabledMsg || t("main_action_unavailable"), 6000);
            return;
          }
          // Ticket 07 step 5: command palette routes through the shared
          // client — no second argv assembly, no child_process authority.
          const client = this.getClient();
          try {
            if (a.id === "paperforge-sync") {
              const vp = (this.app.vault.adapter as any).basePath as string;
              this._autoSync(vp);
              return;
            }
            if (a.id === "paperforge-doctor") {
              pfNotify(this, t("dash_checking") || `Running ${a.commandId}...`);
              const report = await client.doctor();
              const ok = (report as { ok?: boolean })?.ok !== false;
              pfNotify(
                this,
                ok
                  ? a.okMsg || t("dash_doctor_ok")
                  : t("dash_doctor_issues") || "Doctor reported issues",
                ok ? 6000 : 8000
              );
              return;
            }
            if (a.id === "paperforge-repair") {
              pfNotify(this, t("dash_checking") || `Running ${a.commandId}...`);
              await client.repair();
              pfNotify(this, a.okMsg || t("dash_repair_ok"));
              this._settingTab?._refreshAllReadModels();
              return;
            }
            // Unknown tool identity — fail closed, never substitute.
            pfNotify(
              this,
              t("main_unsupported_tool").replace("{id}", String(a.id)),
              8000
            );
          } catch (err: any) {
            pfNotify(
              this,
              t("main_tool_failed")
                .replace("{cmd}", String(a.commandId || a.id))
                .replace("{detail}", formatHumanError(err)),
              8000
            );
          }
        },
      });
    }

    this.addCommand({
      id: "paperforge-migrate-config",
      name: t("cmd_migrate_config") || "Migrate legacy configuration",
      callback: () => this._runLegacyConfigMigration(),
    });

    this.addCommand({
      id: "paperforge-vault-upgrade",
      name: t("main_cmd_check_upgrade"),
      callback: () => {
        void this.openUpgradeModal();
      },
    });

    this.addCommand({
      id: "paperforge-quick-switcher",
      name: t("cmd_quick_switcher") || "PaperForge: Quick Switcher (Papers)",
      callback: () => {
        new PaperForgeQuickSwitcherModal(this.app, this, "open").open();
      },
    });

    this.addCommand({
      id: "paperforge-insert-citation",
      name: t("cmd_insert_citation") || "PaperForge: Insert Citation at Cursor",
      editorCallback: () => {
        new PaperForgeQuickSwitcherModal(this.app, this, "cite").open();
      },
    });

    if (
      typeof (this as { registerEditorSuggest?: unknown })
        .registerEditorSuggest === "function"
    ) {
      this.registerEditorSuggest(
        new PaperForgeCitationSuggest(this.app, this as any)
      );
    }

    this._registerExtendedCommands();

    this._setupEcosystemHooks();

    this._scheduleStartupGuidance();

    const vaultBase = (
      this.app.vault.adapter as unknown as { basePath?: string }
    ).basePath;

    const pluginVersion = this.manifest?.version ?? "";

    const runStartupHydration = () => {
      if (this._unloaded || !vaultBase) return;
      // Fast Rust-native upgrade plan check (< 3ms, zero Python spawned)
      void this.refreshUpgradePlan()
        .then((plan) => {
          if (this._unloaded) return;
          this._refreshSettingTabIfOpen();
          if (
            this.settings._setup_complete === false &&
            this.settings._setup_journey_started !== true &&
            !plan?.provenance?.needs_upgrade &&
            !this._welcomeModalShown
          ) {
            this._welcomeModalShown = true;
            const engineInstalled = Boolean(
              this._hasNativeDaemonReady?.(vaultBase)
            );
            new PaperForgeWelcomeModal(this.app, {
              engineInstalled,
              onStartSetup: ({ consentDownload }) => {
                if (
                  consentDownload &&
                  this.settings.engine_download_consented !== true
                ) {
                  void this.grantEngineDownloadConsent({
                    triggerDownload: !engineInstalled,
                  }).catch(() => undefined);
                }
                if (engineInstalled) {
                  this.openSettingsControlCenter();
                } else {
                  this.openSetupJourney();
                }
              },
              onRemindLater: () => {
                // User dismissed; keep setup available from Settings or ribbon
              },
            }).open();
          }
        })
        .catch(() => undefined);
      // Non-blocking config mirror hydration via native Rust daemon.
      // PF-ARCH-007: _startStateSeqWatcher() MUST run AFTER _hydrateConfigMirrors()
      // so isConfigHydrated() and resolveVaultPaths() are populated first.
      if (this._hasNativeDaemonReady?.(vaultBase)) {
        void this._hydrateConfigMirrors(vaultBase).then(() => {
          if (this._unloaded) return;
          this._startStateSeqWatcher(vaultBase);
          this._startAgentSessionsWatcher();
          this._startConvergenceTimer();
          void this.refreshAgentPresence();
          if (this.settings?._setup_complete !== false) {
            void this.getClient()
              ?.daemonTriggerAutoEmbed?.()
              .catch(() => undefined);
          }
        });
      } else {
        this._startStateSeqWatcher(vaultBase);
        this._startAgentSessionsWatcher();
        this._startConvergenceTimer();
        void this.refreshAgentPresence();
        if (this.settings?._setup_complete !== false) {
          void this.getClient()
            ?.daemonTriggerAutoEmbed?.()
            .catch(() => undefined);
        }
      }
    };

    const scheduleDeferredStartup = () => {
      if (this._unloaded) return;
      this._startupDeferTimer = setTimeout(() => {
        this._startupDeferTimer = null;
        if (this._unloaded) return;
        const prevNativeBin = resolveNativeDaemonBinary({
          vaultPath: vaultBase,
        });
        const prevMeta = readNativeDaemonMeta();

        // Obsidian Store Compliance: never silently download native executables
        // or phone home on onload() before explicit user opt-in. Existing
        // installed/configured vaults are automatically grandfathered.
        const engineConsented = this.hasEngineDownloadConsent(
          vaultBase,
          prevNativeBin,
          prevMeta
        );
        if (!engineConsented) {
          this._startupDaemonCheckPending = false;
          runStartupHydration();
          this._notifySettingTabDaemonSwapFinished();
          return;
        }
        if (this.settings.engine_download_consented !== true) {
          this.settings.engine_download_consented = true;
        }

        const envPinnedDaemon = Boolean(
          process.env.PAPERFORGE_NATIVE_DAEMON_PATH?.trim() && prevNativeBin
        );
        const needsDaemonSwap = Boolean(
          !envPinnedDaemon &&
          pluginVersion &&
          (!prevNativeBin ||
            !prevMeta?.tag ||
            normalizeSemverForCompare(prevMeta.tag) !==
              normalizeSemverForCompare(pluginVersion))
        );
        if (needsDaemonSwap) {
          this._daemonUpdating = true;
          this._emitStateChanged();
          this._refreshSettingTabIfOpen();
        } else {
          runStartupHydration();
        }

        void resolveElectronSessionProxy("https://github.com")
          .then((proxyUrl) => {
            if (proxyUrl && !this._unloaded) {
              setCachedSystemProxy(proxyUrl);
            }
          })
          .catch(() => undefined);

        // Skill sync is independent of the daemon binary download/swap:
        // it only needs vaultBase + the client. Runs at most once per
        // startup (flag-guarded); `force` is set when the binary swapped.
        let skillSyncDone = false;
        const runSkillSyncCheck = (forceSync: boolean) => {
          if (skillSyncDone || !vaultBase || this._unloaded) return;
          skillSyncDone = true;
          const nativeReady = Boolean(this._hasNativeDaemonReady?.(vaultBase));
          const pfHome = resolvePaperForgeHomeDir();
          const hubSkillDir = path.join(pfHome, "skills", "paperforge");
          const hubSkillMd = path.join(hubSkillDir, "SKILL.md");
          const agentRegFile = path.join(pfHome, "agent-installs.json");
          const skillSyncSigFile = path.join(pfHome, ".skill-sync-sig.json");
          const readOrNull = (p: string): Buffer | null => {
            try {
              return fs.existsSync(p) ? fs.readFileSync(p) : null;
            } catch {
              return null;
            }
          };
          const computeCurrentSig = () => {
            const hubBytesNow = readOrNull(hubSkillMd);
            const agentBytesNow = readOrNull(agentRegFile);
            const hubTreeDigest = computeSkillTreeDigest(hubSkillDir);
            return {
              hubBytesNow,
              agentBytesNow,
              sig: computeSkillSyncSignature({
                pluginVersion,
                hubSkillMd: hubBytesNow,
                hubTreeDigest,
                agentInstalls: agentBytesNow,
              }),
            };
          };
          const {
            hubBytesNow: hubBytes,
            agentBytesNow: agentBytes,
            sig: wantSkillSig,
          } = computeCurrentSig();
          let prevSkillSig = "";
          try {
            if (fs.existsSync(skillSyncSigFile)) {
              const sigObj = JSON.parse(
                fs.readFileSync(skillSyncSigFile, "utf-8")
              ) as { sig?: unknown };
              prevSkillSig = typeof sigObj?.sig === "string" ? sigObj.sig : "";
            }
          } catch {
            prevSkillSig = "";
          }
          const prevPluginVersion = prevSkillSig.includes(":")
            ? prevSkillSig.slice(0, prevSkillSig.indexOf(":"))
            : "";
          const upgraded =
            Boolean(pluginVersion) &&
            prevPluginVersion.length > 0 &&
            prevPluginVersion !== pluginVersion;
          const shouldRefreshHub =
            nativeReady && (forceSync || !hubBytes || upgraded);
          const syncAllAndPersist = async () => {
            const res = await this.getClient().skillSyncAll();
            // Persist the signature only on an explicit success schema;
            // failure/anomalous responses leave it stale for next startup.
            if (!isSkillSyncResponseSuccessful(res)) {
              this._logBackgroundError(
                "skillSyncAll.invalid-response",
                new Error(
                  "skill-sync-all returned an unsuccessful or unexpected response"
                )
              );
              return;
            }
            // Re-read hub tree digest and agent-installs.json AFTER skillSyncAll().
            const postSync = computeCurrentSig();
            const postRes = res as { hub_digest?: string };
            const postSig = computeSkillSyncSignature({
              pluginVersion,
              hubSkillMd: postSync.hubBytesNow,
              hubTreeDigest:
                (typeof postRes.hub_digest === "string" &&
                  postRes.hub_digest) ||
                computeSkillTreeDigest(hubSkillDir),
              agentInstalls: postSync.agentBytesNow,
            });
            if (
              !persistSkillSyncSignatureIfSuccessful({
                res,
                sigFile: skillSyncSigFile,
                sig: postSig,
              })
            ) {
              this._logBackgroundError(
                "skillSyncAll.write-signature",
                new Error("failed to persist skill sync signature")
              );
            }
          };
          void (async () => {
            try {
              if (shouldRefreshHub) {
                await ensureSkillsBundleDownloaded(pluginVersion, {
                  home: pfHome,
                  fetchBuffer:
                    typeof requestUrl === "function"
                      ? createObsidianRequestFetcher(requestUrl)
                      : undefined,
                }).catch((err) =>
                  logBackgroundError(this, "ensureSkillsBundleDownloaded", err)
                );
                const hubRes = await this.getClient()
                  .skillSyncHub()
                  .catch((err) => {
                    logBackgroundError(this, "skillSyncHub", err);
                    return null;
                  });
                const hubFailedMissing =
                  hubRes !== null &&
                  typeof hubRes === "object" &&
                  (hubRes as { ok?: unknown }).ok === false;
                if (hubFailedMissing) {
                  const dl = await ensureSkillsBundleDownloaded(pluginVersion, {
                    home: pfHome,
                    force: true,
                    fetchBuffer:
                      typeof requestUrl === "function"
                        ? createObsidianRequestFetcher(requestUrl)
                        : undefined,
                  }).catch(() => null);
                  if (dl?.ok) {
                    await this.getClient()
                      .skillSyncHub()
                      .catch((err) =>
                        logBackgroundError(this, "skillSyncHub.retry", err)
                      );
                  }
                }
                // After refreshing hub on upgrade/missing, also propagate to registered agents.
                const afterHub = computeCurrentSig();
                if (afterHub.agentBytesNow) {
                  await syncAllAndPersist();
                }
                return;
              }
              if ((forceSync || prevSkillSig !== wantSkillSig) && agentBytes) {
                await syncAllAndPersist();
              }
            } catch (err) {
              this._logBackgroundError("skillSyncAll", err);
            }
          })();
        };

        this._startupDaemonCheckPending = true;
        void ensureNativeDaemonDownloaded(pluginVersion, {
          checkVersionUpdate: true,
          useRemoteTtl: true,
          fetchBuffer:
            typeof requestUrl === "function"
              ? createObsidianRequestFetcher(requestUrl)
              : undefined,
          onBeforeReplace: () => {
            this._daemonJobs.clear();
            return this._client?.shutdownTransportAsync();
          },
          onReplace: (swapFn) =>
            this._client
              ? this._client.runWithTransportSwap(swapFn)
              : Promise.resolve(swapFn()),
          onQuarantineSuspected: (binDir) => {
            if (this._unloaded) return;
            this._quarantinedBinDir = binDir;
            this._emitStateChanged();
            this._refreshSettingTabIfOpen();
            pfNotify(this, t("main_defender_notice_short"), 8000);
          },
        })
          .then((downloadedBin) => {
            if (this._unloaded) {
              this._daemonUpdating = false;
              return;
            }
            const swapped = Boolean(
              downloadedBin && downloadedBin !== prevNativeBin
            );
            this._daemonUpdating = false;
            // Non-blocking best-effort companion Rust binary sync
            // (embed + ocr-rs + fetch + trans) directly beside paperforge-daemon
            // in ~/.paperforge/bin/.
            if (
              downloadedBin &&
              !process.env.VITEST &&
              process.env.NODE_ENV !== "test"
            ) {
              void ensureAllCompanionBinaries({
                useRemoteTtl: true,
                fetchChecksumBuffer:
                  typeof requestUrl === "function"
                    ? createObsidianRequestFetcher(
                        requestUrl,
                        MAX_CHECKSUMS_BYTES
                      )
                    : undefined,
                logger: (level, message) => {
                  if (level === "warn" || level === "error") {
                    logBackgroundError(
                      this,
                      "companion-bins",
                      new Error(message)
                    );
                  }
                },
              }).catch((err) =>
                logBackgroundError(this, "companion-bins", err)
              );
            }
            if (needsDaemonSwap) {
              this._lastAutoSyncError = null;
              runStartupHydration();
              void this.reconcileDaemonJobs().catch((err) =>
                logBackgroundError(this, "reconcileDaemonJobs", err)
              );
              this._settingTab?._refreshAllReadModels({ background: true });
              this._refreshSettingTabIfOpen();
            } else if (swapped && vaultBase) {
              this._lastAutoSyncError = null;
              void this.refreshUpgradePlan()
                .then(() => {
                  if (!this._unloaded) this._refreshSettingTabIfOpen();
                })
                .catch((err) =>
                  logBackgroundError(this, "refreshUpgradePlan", err)
                );
              void this.reconcileDaemonJobs().catch((err) =>
                logBackgroundError(this, "reconcileDaemonJobs", err)
              );
              void refreshBaseSnapshotLogged(this, [], "daemon.swapped");
              this._settingTab?._refreshAllReadModels({ background: true });
              this._refreshSettingTabIfOpen();
            }
            if (!vaultBase) {
              this._notifySettingTabDaemonSwapFinished();
              return;
            }
            runSkillSyncCheck(swapped);
            this._notifySettingTabDaemonSwapFinished();
          })
          .catch(() => {
            this._daemonUpdating = false;
            if (this._unloaded) return;
            if (needsDaemonSwap) {
              runStartupHydration();
              this._refreshSettingTabIfOpen();
            }
            runSkillSyncCheck(false);
            this._notifySettingTabDaemonSwapFinished();
          })
          .finally(() => {
            this._startupDaemonCheckPending = false;
          });
      }, 1500);

      if (!this._autoHealTimer && !this._autoHealAttempted) {
        this._autoHealTimer = setTimeout(() => {
          this._autoHealTimer = null;
          void this._maybeAutoHealIncompleteOcr();
        }, 6000);
      }
    };

    // Defer ALL heavy startup hydration until after Obsidian's layout is ready + idle
    const ws = this.app.workspace as unknown as {
      onLayoutReady?: (cb: () => void) => void;
    };
    if (typeof ws?.onLayoutReady === "function") {
      ws.onLayoutReady(() => {
        this._mountFloatingOrb();
        scheduleDeferredStartup();
      });
    } else {
      scheduleDeferredStartup();
    }
  }

  private _needsConfigMigration = false;

  needsConfigMigration(): boolean {
    return this._needsConfigMigration;
  }

  private _hasNativeDaemonReady(vaultBase?: string): boolean {
    if (this._client?.hasDaemonRpc?.()) return true;
    const vb =
      vaultBase ||
      (this.app?.vault?.adapter as unknown as { basePath?: string } | undefined)
        ?.basePath;
    if (resolveNativeDaemonBinary({ vaultPath: vb })) return true;
    return false;
  }

  hydrateConfigMirrors(vaultPath?: string): Promise<void> {
    const vb =
      vaultPath ||
      (this.app?.vault?.adapter as unknown as { basePath?: string } | undefined)
        ?.basePath ||
      "";
    return this._hydrateConfigMirrors(vb);
  }

  /** Thin plugin-assisted migration (#142 §12): dry-run -> confirm -> migrate
   * -> re-hydrate -> purge legacy domain values from data.json. */
  private _runLegacyConfigMigration(): void {
    const vaultPath = (
      this.app.vault.adapter as unknown as { basePath?: string }
    ).basePath;
    if (!vaultPath) return;
    void (async () => {
      let dryError: unknown = null;
      const dry = await this.getClient()
        .configMigrate(true)
        .catch((e) => {
          dryError = e;
          return null;
        });
      if (dryError) {
        // The dry run is the authority's verdict: a legacy file it cannot
        // migrate must not be offered as "No conflicts".
        pfNotify(
          this,
          t("main_config_migrate_failed").replace(
            "{detail}",
            formatHumanError(dryError)
          ),
          10000
        );
        return;
      }
      const summary =
        dry && dry.warnings?.length
          ? dry.warnings.join("\n")
          : "No conflicts; legacy path keys will move under vault_config.";
      new ConfirmMigrationModal(
        this.app,
        summary,
        async () => {
          try {
            await this.getClient().configMigrate(false);
          } catch (e) {
            // A failed migrate must not fall through to the success path
            // (re-hydrate, clear the flag, "configuration migrated").
            pfNotify(
              this,
              t("main_config_migrate_failed").replace(
                "{detail}",
                formatHumanError(e)
              ),
              10000
            );
            return;
          }
          // Re-hydrate mirrors from the canonical config, then purge the
          // legacy domain values from data.json (#142 §12 step 4/5).
          try {
            const list = await this.getClient().configList();
            applyPathConfigFromList(this.settings, list.fields);
            const pick = (key: string) =>
              list.fields.find((f) => f.key === key)?.value;
            const apiBase = String(pick("vector_db_api_base") ?? "");
            const apiModel = String(pick("vector_db_api_model") ?? "");
            const providerType = String(pick("vector_db_provider_type") ?? "");
            const ocrJobUrl = String(pick("paddleocr_job_url") ?? "");
            const ocrModel = String(pick("paddleocr_model") ?? "");
            const agentPlatform = String(pick("agent_platform") ?? "");
            if (apiBase) this.settings.vector_db_api_base = apiBase;
            if (apiModel) this.settings.vector_db_api_model = apiModel;
            if (providerType)
              this.settings.vector_db_provider_type = providerType;
            if (ocrJobUrl) this.settings.paddleocr_job_url = ocrJobUrl;
            if (ocrModel) this.settings.paddleocr_model = ocrModel;
            if (agentPlatform) this.settings.agent_platform = agentPlatform;
          } catch {
            /* mirrors keep prior values; canonical file is authoritative */
          }
          this._needsConfigMigration = false;
          await this.saveSettings();
          pfNotify(this, t("main_config_migrated"));
        },
        this.layerStack
      ).open();
    })();
  }

  /** Fast non-blocking stat fingerprint of Zotero DB so idle ticks spawn 0 Python processes. */
  private async _readZoteroFingerprint(): Promise<string | null> {
    const zDir = this.settings?.zotero_data_dir?.trim();
    if (!zDir) return null;
    try {
      const dbStat = await fs.promises.stat(path.join(zDir, "zotero.sqlite"));
      let walPart = "";
      try {
        const walStat = await fs.promises.stat(
          path.join(zDir, "zotero.sqlite-wal")
        );
        walPart = `|${walStat.mtimeMs}:${walStat.size}`;
      } catch {
        // WAL file absent when Zotero is closed
      }
      return `${dbStat.mtimeMs}:${dbStat.size}${walPart}`;
    } catch {
      return null;
    }
  }

  private _hasActiveBackgroundWork(): boolean {
    if (this._autoSyncRunning || this._ocrRunning || this._indexRunLocal) {
      return true;
    }
    if (this._daemonJobs) {
      for (const job of this._daemonJobs.values()) {
        const status = String(job.status ?? "").toLowerCase();
        if (
          status === "queued" ||
          status === "running" ||
          status === "cancelling"
        ) {
          return true;
        }
      }
    }
    return false;
  }

  /** Periodic convergence check: skips Python sync completely if Zotero DB hasn't changed. */
  private _maybeAutoSync(vaultPath: string): void {
    if (
      this._autoSyncRunning ||
      this._daemonUpdating ||
      this.isRuntimeUpdating() ||
      this.isHealing()
    ) {
      return;
    }
    if (this._hasActiveBackgroundWork()) return;
    if (this.settings?._setup_complete === false) return;
    if (this._hasUnmigratedLegacyLayoutSync(vaultPath)) return;
    if (this._upgradePlanCache?.provenance?.needs_upgrade === true) {
      return;
    }
    if (this._upgradePlanCache?.manifest_state?.heal_pending === true) {
      void this.refreshUpgradePlan();
      return;
    }
    if (this._upgradePlanLoaded === false) {
      void this.refreshUpgradePlan();
      return;
    }
    const libCap = this.settings?.capabilityState?.library;
    if (
      libCap?.reason?.code === "library.zotero_missing" ||
      libCap?.capability_state === "missing_input" ||
      libCap?.user_state === "setup_required"
    ) {
      return;
    }
    if (!this._hasNativeDaemonReady?.(vaultPath)) return;
    void (async () => {
      const sig = await this._readZoteroFingerprint();
      if (
        sig &&
        this._lastSyncedZoteroSig &&
        sig === this._lastSyncedZoteroSig
      ) {
        return;
      }
      this._autoSync(vaultPath, sig ?? undefined);
    })();
  }

  private _startConvergenceTimer() {
    if (this._unloaded) return;
    const vaultPath = (this.app.vault.adapter as any).basePath as string;
    const cadenceMs =
      Math.max(30, this.settings.autoSyncIntervalSeconds ?? 120) * 1000;

    if (this.settings.autoSyncEnabled === false) {
      return;
    }
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    this._maybeAutoSync(vaultPath);
    this._pollTimer = setInterval(() => {
      if (this._unloaded || !isConfigHydrated()) return;
      this._maybeAutoSync(vaultPath);
      const planProv = this._upgradePlanCache?.provenance;
      const planManifest = this._upgradePlanCache?.manifest_state;
      const upgradeBlocked =
        !this._upgradePlanLoaded ||
        this._upgradeModalOpen ||
        planProv?.needs_upgrade === true ||
        planManifest?.heavy_cutover_pending === true ||
        planManifest?.heal_pending === true ||
        this._hasUnmigratedLegacyLayoutSync(vaultPath);
      if (
        !this._daemonUpdating &&
        !this.isRuntimeUpdating() &&
        !this.isHealing() &&
        !this._hasActiveBackgroundWork() &&
        !upgradeBlocked &&
        this.settings?._setup_complete !== false
      ) {
        void this.getClient()
          ?.daemonTriggerAutoEmbed?.()
          .catch(() => undefined);
      }
    }, cadenceMs);
  }

  // T8: mtime scanner deleted — the convergence tick fires sync directly.

  private _autoSync(vaultPath: string, expectedZoteroSig?: string) {
    if (this._settingTab?.hasUnappliedLibraryChanges) return;
    if (
      this._autoSyncRunning ||
      this._daemonUpdating ||
      this.isRuntimeUpdating() ||
      this.isHealing()
    ) {
      return;
    }
    if (this._hasActiveBackgroundWork()) return;
    if (this.settings?._setup_complete === false) return;
    if (this._hasUnmigratedLegacyLayoutSync(vaultPath)) return;
    if (
      this._upgradePlanLoaded === false ||
      this._upgradePlanCache?.provenance?.needs_upgrade === true ||
      this._upgradePlanCache?.manifest_state?.heavy_cutover_pending === true ||
      this._upgradePlanCache?.manifest_state?.heal_pending === true
    ) {
      return;
    }
    this._autoSyncRunning = true;
    this._syncStartedAt = Date.now();
    this._emitStateChanged();
    this._refreshSettingTabIfOpen();

    void (async () => {
      let ok = false;
      try {
        const client = this.getClient();
        const result = await client.sync();
        ok = result?.ok !== false;
        if (ok) {
          this._lastAutoSyncError = null;
          this._lastSyncTime = new Date().toLocaleTimeString();
          this._lastSyncedZoteroSig =
            expectedZoteroSig ?? (await this._readZoteroFingerprint());
          void orchestrateFromSync(JSON.stringify(result), {
            runAction: (req) => client.runAction(req),
            silentPending: true,
            notifyHost: this,
          });
          this._settingTab?._refreshAllReadModels({ background: true });
          if (vaultPath) this._startStateSeqWatcher(vaultPath);
          if (
            typeof (
              this.app as unknown as { workspace?: { trigger?: unknown } }
            )?.workspace?.trigger === "function"
          ) {
            void refreshBaseSnapshotLogged(
              this,
              [],
              "sync.refreshBaseSnapshot"
            );
          }
        } else {
          const errObj = (
            result as { error?: { code?: string; message?: string } }
          )?.error;
          const vaultBlock = classifyVaultUpgradeSyncError(
            errObj?.code,
            errObj?.message
          );
          const isZoteroUnconfigured =
            errObj?.code === "library.zotero_missing" ||
            /zotero data directory not configured/i.test(errObj?.message || "");
          if (vaultBlock || isZoteroUnconfigured) {
            this._lastAutoSyncError = null;
            if (vaultBlock) {
              void this.refreshUpgradePlan()
                .then(() => this._refreshSettingTabIfOpen())
                .catch((err) =>
                  logBackgroundError(this, "refreshUpgradePlan", err)
                );
            }
          } else {
            this._lastAutoSyncError = {
              message: formatHumanError(errObj?.message || "sync_failed"),
              at: Date.now(),
            };
          }
        }
      } catch (err: unknown) {
        ok = false;
        const rawMsg = err instanceof Error ? err.message : String(err ?? "");
        const isZoteroUnconfigured =
          /library\.zotero_missing|zotero data directory not configured/i.test(
            rawMsg
          );
        const vaultBlock = classifyVaultUpgradeSyncError(null, rawMsg);
        if (vaultBlock) {
          this._lastAutoSyncError = null;
          void this.refreshUpgradePlan()
            .then(() => this._refreshSettingTabIfOpen())
            .catch((err) =>
              logBackgroundError(this, "refreshUpgradePlan", err)
            );
        } else if (isZoteroUnconfigured) {
          this._lastAutoSyncError = null;
        } else if (
          // Never surface transient internal daemon hot-swap restarts as sync errors
          !this._daemonUpdating &&
          !rawMsg.toLowerCase().includes("daemon shut down")
        ) {
          this._lastAutoSyncError = {
            message: formatHumanError(err),
            at: Date.now(),
          };
        }
      } finally {
        this._autoSyncRunning = false;
        this._syncStartedAt = null;
        this._memoryStatusText = null;
        this._emitStateChanged();
        this._refreshSettingTabIfOpen();
      }
    })();
  }

  // T8: OCR mtime scanning deleted — the convergence tick fires sync only.

  readPaperforgeJson(): Record<string, string> {
    // #142 / C0: removed — the plugin never parses paperforge.json. Values
    // come from `paperforge config list` (hydrated into settings mirrors).
    return {};
  }

  savePaperforgeJson(_pathConfig: Record<string, string | undefined>): void {
    // #142 / C0: removed — the plugin never writes paperforge.json. Mutations
    // route through `paperforge config set/unset` (config-client). Retired
    // stub: no Console noise, no behavior change.
  }

  /**
   * Obsidian Community Plugin Store compliance: explicit opt-in consent gate
   * for native engine downloads and remote version checks. Existing configured
   * or installed vaults are auto-treated as consented so current users are
   * never disrupted.
   */
  hasEngineDownloadConsent(
    vaultBase?: string,
    preResolvedNativeBin?: string | null,
    preReadMeta?: ReturnType<typeof readNativeDaemonMeta>
  ): boolean {
    if (this.settings?.engine_download_consented === true) return true;
    if (this.settings?._setup_complete === true) return true;
    if (this.settings?.last_seen_version) return true;
    const nativeBin =
      preResolvedNativeBin !== undefined
        ? preResolvedNativeBin
        : resolveNativeDaemonBinary({ vaultPath: vaultBase });
    if (nativeBin) return true;
    const meta =
      preReadMeta !== undefined ? preReadMeta : readNativeDaemonMeta();
    if (meta) return true;
    const resolvedVault =
      vaultBase ||
      (this.app?.vault?.adapter as unknown as { basePath?: string } | undefined)
        ?.basePath ||
      "";
    if (resolvedVault) {
      try {
        if (
          fs.existsSync(path.join(resolvedVault, "paperforge.json")) ||
          fs.existsSync(path.join(resolvedVault, ".paperforge"))
        ) {
          return true;
        }
      } catch {
        // Ignore filesystem stat errors on fresh/virtual vaults
      }
    }
    return false;
  }

  /**
   * Persist explicit user consent for downloading the PaperForge native engine
   * and optionally trigger the initial download immediately.
   */
  async grantEngineDownloadConsent(opts?: {
    triggerDownload?: boolean;
    proxyUrl?: string;
  }): Promise<string | null> {
    this.settings.engine_download_consented = true;
    await this.saveSettings();
    if (opts?.triggerDownload === false) return null;
    const pluginVersion = String(this.manifest?.version || "").trim();
    const proxyUrl = opts?.proxyUrl?.trim() || undefined;
    return ensureNativeDaemonDownloaded(pluginVersion, {
      checkVersionUpdate: true,
      useRemoteTtl: true,
      ...(proxyUrl ? { proxyUrl } : {}),
      fetchBuffer:
        typeof requestUrl === "function"
          ? createObsidianRequestFetcher(requestUrl)
          : undefined,
      onBeforeReplace: () => {
        this._daemonJobs.clear();
        return this._client?.shutdownTransportAsync();
      },
      onReplace: (swapFn) =>
        this._client
          ? this._client.runWithTransportSwap(swapFn)
          : Promise.resolve(swapFn()),
    });
  }

  private _isLeafAlive(
    leaf: WorkspaceLeaf | null | undefined,
    expectedViewType?: string
  ): leaf is WorkspaceLeaf {
    if (!leaf) return false;
    try {
      const ws = this.app?.workspace;
      if (expectedViewType && typeof ws?.getLeavesOfType === "function") {
        const leaves = ws.getLeavesOfType(expectedViewType);
        if (Array.isArray(leaves) && leaves.includes(leaf)) return true;
      }
      const container = (leaf as unknown as { containerEl?: HTMLElement })
        .containerEl;
      if (container && typeof container.isConnected === "boolean") {
        return container.isConnected;
      }
      return Boolean((leaf as unknown as { parent?: unknown }).parent);
    } catch {
      return false;
    }
  }

  /** Open a paper inside the built-in Obsidian sidecar PDF annotator tab. */
  async openPaperPdf(
    paperKey: string,
    opts?: {
      page?: number;
      annId?: string;
      focusRects?: number[][];
      focusLabel?: string;
      targetId?: string;
    }
  ): Promise<void> {
    await this._openPaperPdfLeaf(paperKey, opts);
  }

  private async _openPaperPdfLeaf(
    paperKey: string,
    opts?: {
      page?: number;
      annId?: string;
      focusRects?: number[][];
      focusLabel?: string;
      targetId?: string;
      reuseSplitLeaf?: boolean;
      leafMode?: "tab" | "split";
      preferNewSplit?: boolean;
    }
  ): Promise<WorkspaceLeaf | undefined> {
    if (!paperKey) return undefined;
    const state: PdfAnnotatorOpenState = {
      paperKey,
      page: opts?.page,
      annId: opts?.annId,
      focusRects: opts?.focusRects,
      focusLabel: opts?.focusLabel,
      targetId: opts?.targetId,
    };
    const pdfLeaves = this.app.workspace.getLeavesOfType(
      VIEW_TYPE_PAPERFORGE_PDF
    );
    const existing = pdfLeaves.find((leaf) => {
      const st = leaf.getViewState().state as
        | Partial<PdfAnnotatorOpenState>
        | undefined;
      return st?.paperKey === paperKey;
    });
    const reusableSplitPdf =
      !existing &&
      !opts?.preferNewSplit &&
      opts?.reuseSplitLeaf &&
      this._isLeafAlive(this._splitPdfLeaf, VIEW_TYPE_PAPERFORGE_PDF)
        ? this._splitPdfLeaf
        : null;
    const leaf =
      existing ??
      reusableSplitPdf ??
      this.app.workspace.getLeaf(opts?.leafMode ?? "tab");
    if (opts?.reuseSplitLeaf) {
      this._splitPdfLeaf = leaf;
    }
    await leaf.setViewState({
      type: VIEW_TYPE_PAPERFORGE_PDF,
      active: true,
      state: { ...state },
    });
    await this.app.workspace.revealLeaf(leaf);
    (
      this.app.workspace as unknown as {
        setActiveLeaf?: (l: WorkspaceLeaf, o?: { focus?: boolean }) => void;
      }
    ).setActiveLeaf?.(leaf, { focus: true });
    this._syncFloatingOrb(undefined, undefined, leaf);
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (!this._unloaded && this._isOrbLeafVisibleInPane(leaf)) {
          this._syncFloatingOrb(undefined, undefined, leaf);
        }
      });
    }
    if (
      existing &&
      (opts?.page !== undefined ||
        opts?.annId ||
        opts?.focusRects?.length ||
        opts?.targetId) &&
      existing.view instanceof PaperForgePdfView
    ) {
      if (existing.view.getSurfaceMode() === "reconstruct") {
        existing.view.scrollReconstructTarget({
          id: opts?.targetId,
          label: opts?.focusLabel,
          page: opts?.page,
          annId: opts?.annId,
        });
      } else if (
        opts.focusRects &&
        opts.focusRects.length > 0 &&
        opts.page !== undefined
      ) {
        existing.view.focusEvidenceAnchor(
          opts.page,
          opts.focusRects,
          opts.focusLabel
        );
      } else if (opts.page !== undefined && !opts.annId) {
        existing.view.scrollToPage(opts.page);
      }
      // annId present: setViewState above already routed to the annotation's
      // own page via view.setState — scrolling to the stale explicit page
      // here would override the annotation landing.
    }
    return leaf;
  }

  /** Resolve a vault note TFile by path or zoteroKey without creating phantom files. */
  private _resolveVaultNoteFile(
    filePath: string,
    paperKey: string
  ): TFile | null {
    const vaultApi = this.app?.vault as unknown as {
      getAbstractFileByPath?: (p: string) => unknown;
      getMarkdownFiles?: () => TFile[];
    };
    const normPath = String(filePath || "")
      .replace(/\\/g, "/")
      .trim();
    const isFile = (node: unknown): node is TFile =>
      Boolean(node) &&
      typeof node === "object" &&
      "extension" in (node as Record<string, unknown>);
    const direct =
      normPath && typeof vaultApi?.getAbstractFileByPath === "function"
        ? vaultApi.getAbstractFileByPath(normPath)
        : null;
    if (
      isFile(direct) &&
      ((direct as unknown as { stat?: { size?: number } })?.stat?.size ?? 1) > 0
    ) {
      return direct;
    }
    if (paperKey && typeof vaultApi?.getMarkdownFiles === "function") {
      const matches = vaultApi
        .getMarkdownFiles()
        .filter(
          (f) =>
            f.basename === paperKey ||
            (typeof f.basename === "string" &&
              f.basename.startsWith(`${paperKey} - `))
        );
      const healthy = matches.find(
        (f) =>
          ((f as unknown as { stat?: { size?: number } })?.stat?.size ?? 1) > 0
      );
      if (healthy) return healthy;
      if (isFile(direct)) return direct;
      if (matches[0]) return matches[0];
    }
    return isFile(direct) ? direct : null;
  }

  /** Open PDF reader side-by-side with its formal Markdown note, reusing an existing split leaf instead of spawning infinite tabs. */
  async openPaperSplitReading(
    paperKey: string,
    notePath?: string,
    pdfOpts?: {
      page?: number;
      annId?: string;
      focusRects?: number[][];
      focusLabel?: string;
    }
  ): Promise<void> {
    if (!paperKey) return;
    let targetPath =
      notePath ||
      this._baseSnapshotCache?.rows?.[paperKey]?.main_note_path ||
      "";
    if (!targetPath) {
      try {
        const dash = await this.getClient().dashboardStats();
        const found = (dash?.items ?? []).find(
          (it: {
            zotero_key?: string;
            main_note_path?: string;
            note_path?: string;
          }) => it?.zotero_key === paperKey
        );
        targetPath = String(
          found?.main_note_path || found?.note_path || ""
        ).trim();
      } catch {
        // Ignore fallback lookup errors
      }
    }

    const targetFile = this._resolveVaultNoteFile(targetPath, paperKey);
    const ws = this.app?.workspace as unknown as {
      getLeavesOfType?: (t: string) => WorkspaceLeaf[];
      getLeaf?: (
        mod?: boolean | "tab" | "split" | "window"
      ) => WorkspaceLeaf | null;
      revealLeaf?: (leaf: WorkspaceLeaf) => Promise<void> | void;
      setActiveLeaf?: (leaf: WorkspaceLeaf, opts?: { focus?: boolean }) => void;
    };

    const mdLeaves =
      typeof ws?.getLeavesOfType === "function"
        ? ws.getLeavesOfType("markdown")
        : [];
    // Check if the exact Markdown note is already open BEFORE opening the PDF
    // so we open the PDF in a separate "split" pane instead of burying it in the same tab group.
    const exactLeaf = targetFile
      ? mdLeaves.find((l) => {
          const file = (l.view as { file?: { path?: string } } | undefined)
            ?.file;
          return file?.path === targetFile.path;
        })
      : undefined;
    const exactParent = (
      exactLeaf as unknown as { parent?: unknown } | undefined
    )?.parent;
    const pdfLeavesBefore =
      typeof ws?.getLeavesOfType === "function"
        ? ws.getLeavesOfType(VIEW_TYPE_PAPERFORGE_PDF)
        : [];
    const existingPdfBefore = pdfLeavesBefore.find((leaf) => {
      const st = leaf.getViewState().state as
        | Partial<PdfAnnotatorOpenState>
        | undefined;
      return st?.paperKey === paperKey;
    });
    const reusablePdfBefore =
      !existingPdfBefore &&
      this._isLeafAlive(this._splitPdfLeaf, VIEW_TYPE_PAPERFORGE_PDF)
        ? this._splitPdfLeaf
        : null;
    const candidatePdfBefore = existingPdfBefore ?? reusablePdfBefore;
    const candidatePdfParent = (
      candidatePdfBefore as unknown as { parent?: unknown } | undefined
    )?.parent;
    const pdfInOtherSplit = Boolean(
      candidatePdfBefore &&
      exactLeaf &&
      exactParent !== undefined &&
      candidatePdfParent !== undefined &&
      exactParent !== candidatePdfParent
    );
    const openPdfAsSplit = Boolean(exactLeaf && !pdfInOtherSplit);

    const pdfLeaf = await this._openPaperPdfLeaf(paperKey, {
      ...pdfOpts,
      reuseSplitLeaf: true,
      leafMode: openPdfAsSplit ? "split" : "tab",
      preferNewSplit: openPdfAsSplit,
    });

    if (targetFile && typeof ws?.getLeaf === "function") {
      // 1. Exact note already open -> keep it visible if in another split group,
      // and NEVER switch focus back onto exactLeaf over pdfLeaf!
      if (exactLeaf && exactLeaf !== pdfLeaf) {
        this._splitNoteLeaf = exactLeaf;
        const pdfParent = (
          pdfLeaf as unknown as { parent?: unknown } | undefined
        )?.parent;
        const inDifferentSplit =
          exactParent !== undefined &&
          pdfParent !== undefined &&
          exactParent !== pdfParent;
        if (inDifferentSplit) {
          await ws.revealLeaf?.(exactLeaf);
        }
        if (pdfLeaf) {
          await ws.revealLeaf?.(pdfLeaf);
          ws.setActiveLeaf?.(pdfLeaf, { focus: true });
          this._syncFloatingOrb(undefined, undefined, pdfLeaf);
        }
        return;
      }

      // 2. Previously opened split note leaf still alive -> reuse it
      let reusableNoteLeaf: WorkspaceLeaf | null = null;
      if (
        this._splitNoteLeaf &&
        this._splitNoteLeaf !== pdfLeaf &&
        this._isLeafAlive(this._splitNoteLeaf, "markdown")
      ) {
        reusableNoteLeaf = this._splitNoteLeaf;
      } else {
        // 3. Another live Markdown leaf in a sibling split group -> reuse it
        const pdfParent = (
          pdfLeaf as unknown as { parent?: unknown } | undefined
        )?.parent;
        reusableNoteLeaf =
          mdLeaves.find((l) => {
            if (l === pdfLeaf) return false;
            const lParent = (l as unknown as { parent?: unknown }).parent;
            return pdfParent !== undefined && lParent !== undefined
              ? lParent !== pdfParent
              : false;
          }) ?? null;
      }

      const noteLeaf = reusableNoteLeaf ?? ws.getLeaf("split");
      if (
        noteLeaf &&
        typeof (
          noteLeaf as unknown as { openFile?: (f: TFile) => Promise<void> }
        ).openFile === "function"
      ) {
        this._splitNoteLeaf = noteLeaf;
        await (
          noteLeaf as unknown as { openFile: (f: TFile) => Promise<void> }
        ).openFile(targetFile);
        await ws.revealLeaf?.(noteLeaf);
        ws.setActiveLeaf?.(noteLeaf, { focus: true });
        this._syncFloatingOrb(undefined, undefined, noteLeaf);
        return;
      }
    }

    await openVaultFileSafely(this.app, {
      filePath: targetPath || null,
      zoteroKey: paperKey,
      mod: "split",
    });
  }

  /** Open the 4-stage setup wizard inside a dedicated Obsidian modal. */
  openSetupWizardModal(): boolean {
    if (!this._settingTab) return false;
    (this._settingTab as unknown as { _setupStage: number })._setupStage = 1;
    (
      this._settingTab as unknown as {
        _setupJourneyDismissedForSession?: boolean;
      }
    )._setupJourneyDismissedForSession = false;
    new PaperForgeSetupWizardModal(this.app, this._settingTab as any).open();
    return true;
  }

  getBaseSnapshotCache(): BaseTableSnapshotDto | null {
    return this._baseSnapshotCache ?? null;
  }

  getBaseFilters(viewKey: string): {
    query?: string;
    domain?: string;
    collection?: string;
    status?: string;
    minIf?: number;
  } {
    if (!this._localFiltersCache) {
      const appAny = this.app as unknown as {
        loadLocalStorage?: (k: string) => unknown;
      };
      let loaded: unknown = null;
      if (typeof appAny?.loadLocalStorage === "function") {
        try {
          loaded = appAny.loadLocalStorage("paperforge:base-filters");
        } catch {
          loaded = null;
        }
      }
      if (loaded && typeof loaded === "object" && !Array.isArray(loaded)) {
        this._localFiltersCache = {
          ...(loaded as Record<string, Record<string, unknown>>),
        } as NonNullable<PaperForgePlugin["_localFiltersCache"]>;
      } else {
        this._localFiltersCache = { ...(this.settings._baseFilters ?? {}) };
      }
    }
    const map = this._localFiltersCache;
    return { ...(map[viewKey] ?? map.default ?? {}) };
  }

  setBaseFilters(
    viewKey: string,
    next: {
      query?: string;
      domain?: string;
      collection?: string;
      status?: string;
      minIf?: number;
    }
  ): void {
    const map = this._localFiltersCache ?? {
      ...(this.settings._baseFilters ?? {}),
    };
    map[viewKey || "default"] = { ...next };
    this._localFiltersCache = map;
    const appAny = this.app as unknown as {
      saveLocalStorage?: (k: string, v: unknown) => void;
    };
    if (typeof appAny?.saveLocalStorage === "function") {
      try {
        appAny.saveLocalStorage("paperforge:base-filters", map);
        return;
      } catch {
        // Fall through to settings fallback
      }
    }
    if (!this.settings._baseFilters) {
      this.settings._baseFilters = {};
    }
    this.settings._baseFilters[viewKey || "default"] = { ...next };
    void this.saveSettings();
  }

  private _refreshLocalActivity(): void {
    const generation = ++this._embedReadGeneration;
    const orbQueueOpen = this._floatingOrb?.getActivePopover() === "queue";
    if (
      (!this._statusPopoverEl && !orbQueueOpen) ||
      !this.settings.local_embedding_enabled ||
      this.settings.vector_db_provider_type !== "onnx_local"
    )
      return;
    void this.getClient()
      .getLocalEmbedStatus()
      .then((status) => {
        if (
          generation !== this._embedReadGeneration ||
          (!this._statusPopoverEl &&
            this._floatingOrb?.getActivePopover() !== "queue")
        )
          return;
        this._lastLocalStatus = status;
        this._refreshStatusPopoverIfOpen(true);
        this._floatingOrb?.update();
      });
  }

  async pauseEmbedBuild(): Promise<void> {
    const client = this.getClient();
    if (
      /^(action\.)?embed\./.test(client.activeOperationId ?? "") &&
      !Array.from(this._daemonJobs.values()).some((j) => j.kind === "embed")
    ) {
      client.cancelActiveOperation();
      pfNotify(this, t("activity_pause_pending"));
      return;
    }
    const result = await client.pauseAutoEmbed();
    if (result.ok === false || !result.paused) {
      pfNotify(this, t("activity_pause_failed"));
      return;
    }
    // The daemon owns the terminal event. Removing a cancelling job here
    // would transiently claim the queue was idle.
    pfNotify(
      this,
      t(
        result.cancelled
          ? "activity_pause_pending"
          : "status_embed_paused_notice"
      )
    );
    this._settingTab?.refreshLocalEmbedStatus?.();
    this._refreshLocalActivity();
  }

  async resumeEmbedBuild(): Promise<void> {
    const { started, ok } = await this.getClient().resumeAutoEmbed();
    if (!started || ok === false) pfNotify(this, t("activity_resume_failed"));
    this._settingTab?.refreshLocalEmbedStatus?.();
    this._refreshLocalActivity();
  }
  /**
   * Cancel a renderer-local stream owned by this plugin instance.
   * Ownership = a matching active operation id (or the in-flight local OCR
   * auto-upgrade loop, which has no stream between batches). Returns false
   * when this instance owns no such stream — callers must not claim success.
   */
  private _cancelOwnedLocalStream(task: ActiveBackgroundTask): boolean {
    const client = this.getClient() as {
      activeOperationId?: string | null;
      isOperationActive?: () => boolean;
      cancelActiveOperation?: () => undefined;
    };
    const op = String(client?.activeOperationId ?? "").replace(/^action\./, "");
    if (task.kind === "ocr" && this._ocrAutoUpgradeInFlight) {
      this.pauseAutoOcrUpgrade();
      if (
        /^(ocr\.|index\.run)/.test(op) &&
        typeof client.cancelActiveOperation === "function" &&
        client.isOperationActive?.()
      ) {
        client.cancelActiveOperation();
      }
      return true;
    }
    if (!client?.isOperationActive?.() || !op) return false;
    const owned =
      task.kind === "ocr"
        ? /^(ocr\.|index\.run)/.test(op)
        : task.kind === "index"
          ? /^(index\.run|memory\.)/.test(op)
          : task.kind === "embed"
            ? /^embed\./.test(op)
            : false;
    if (!owned || typeof client.cancelActiveOperation !== "function") {
      return false;
    }
    client.cancelActiveOperation();
    return true;
  }

  /**
   * Request cancellation of one OCR task, daemon or local stream.
   * Ownership is re-checked at click time (daemon job still tracked here and
   * non-terminal, or a local stream this instance owns); a refusal replies
   * with explicit failure feedback instead of silently swallowing it.
   * Success only means "stop requested" — the terminal event clears the task.
   */
  private async _cancelOcrBackgroundTask(task: ActiveBackgroundTask) {
    if (task.jobId) {
      const tracked = this._daemonJobs?.get(task.jobId);
      if (tracked) {
        if (tracked.status === "cancelling") {
          pfNotify(this, t("activity_pause_pending"));
          return true;
        }
        const terminal = ["succeeded", "failed", "cancelled"].includes(
          String(tracked.status ?? "")
        );
        if (!terminal) {
          try {
            const res = await this.getClient().daemonCancelJob(task.jobId);
            if (!res?.ok) {
              pfNotify(this, t("activity_pause_failed"));
              return false;
            }
            pfNotify(this, t("activity_pause_pending"));
            return true;
          } catch (e) {
            console.warn("PaperForge daemonCancelJob failed:", e);
            pfNotify(this, t("activity_pause_failed"));
            return false;
          }
        }
      }
      // Stale job id (not tracked here): fall through to the local-stream
      // ownership check instead of cancelling a job we do not own.
    }
    if (this._cancelOwnedLocalStream(task)) {
      pfNotify(this, t("activity_pause_pending"));
      return true;
    }
    pfNotify(this, t("activity_pause_failed"));
    return false;
  }

  async pauseAllBackgroundTasks(): Promise<void> {
    const tasks = this.getActiveBackgroundTasks();
    if (tasks.some((t) => t.kind === "embed" && t.pausable !== false)) {
      await this.pauseEmbedBuild();
    }
    for (const task of tasks) {
      if (task.pausable === false) continue;
      if (task.kind === "ocr") {
        await this._cancelOcrBackgroundTask(task);
      } else if (task.kind === "index") {
        if (task.jobId) {
          try {
            const res = await this.getClient().daemonCancelJob(task.jobId);
            if (!res?.ok) pfNotify(this, t("activity_pause_failed"));
            else pfNotify(this, t("activity_pause_pending"));
          } catch (e) {
            console.warn("PaperForge daemonCancelJob failed:", e);
            pfNotify(this, t("activity_pause_failed"));
          }
        } else if (this._cancelOwnedLocalStream(task)) {
          pfNotify(this, t("activity_pause_pending"));
        } else {
          pfNotify(this, t("activity_pause_failed"));
        }
      }
    }
    this._updateStatusBar();
  }

  async triggerLocalOcrRepair(): Promise<void> {
    const client = this.getClient();
    if (client.isOperationActive()) {
      const isZh = getActiveLang() === "zh";
      const activeId = client.activeOperationId || "";
      pfNotify(
        this,
        isZh
          ? `后台任务（${activeId || "运行中"}）正在占用，请稍候或暂停后再试。`
          : `Background operation (${activeId || "active"}) is running. Wait or pause it first.`
      );
      return;
    }
    try {
      const isZh = getActiveLang() === "zh";
      // No scope=all and no ok-flag success: repair runs only the exact
      // derived-only list from a fresh plan, via the shared upgrade path
      // (which records the outcome only from reported rebuilt keys).
      if (typeof client.daemonOcrUpgrades !== "function") {
        // Legacy daemon without ocr.upgrades: no determined list exists,
        // so the only honest guidance is to re-detect first.
        this._recordDaemonNotice(
          "ocr.repair",
          "warning",
          isZh
            ? "当前服务暂不支持确定可本地修复的名单，请先重新检测后重试。"
            : "This service cannot determine the exact local-repair list yet. Re-detect, then retry."
        );
        return;
      }
      const plan = await client.daemonOcrUpgrades();
      const exactKeys = exactDerivedOnlyKeys(plan);
      if (exactKeys.length === 0) {
        this._recordDaemonNotice(
          "ocr.repair",
          "info",
          isZh
            ? "已按最新计划核对：暂无可本地修复的条目。"
            : "Checked against the latest plan: nothing needs local repair."
        );
        return;
      }
      // Explicit repair click overrides an earlier manual pause; the
      // shared path re-fetches, intersects with this confirmed list, and
      // records done only from reported rebuilt keys.
      this._ocrAutoUpgradePausedByUser = false;
      await this.checkAndMaybeAutoUpgradeOcr({
        autoStart: true,
        forceRefresh: true,
        confirmedKeys: exactKeys,
      });
      this._settingTab?._refreshAllReadModels({ background: true });
      this._settingTab?.refreshIfOpen();
    } catch (e) {
      console.warn("PaperForge triggerLocalOcrRepair failed:", e);
      if (!this._unloaded) {
        this._recordDaemonNotice(
          "ocr.repair",
          "warning",
          t("ocr_failed_notice")
        );
      }
    }
  }

  pauseAutoOcrUpgrade(): void {
    this._ocrAutoUpgradePausedByUser = true;
  }

  /** Resume entry after a manual pause: clears the pause flag and re-runs
   * against a freshly fetched plan (never the stale paused list). */
  resumeAutoOcrUpgrade(opts?: { confirmedKeys?: string[] }) {
    this._ocrAutoUpgradePausedByUser = false;
    return this.checkAndMaybeAutoUpgradeOcr({
      autoStart: true,
      forceRefresh: true,
      confirmedKeys: opts?.confirmedKeys,
    });
  }

  async checkAndMaybeAutoUpgradeOcr(opts?: {
    autoStart?: boolean;
    forceRefresh?: boolean;
    confirmedKeys?: string[];
  }): Promise<OcrUpgradesReportDto | null> {
    if (this._unloaded) return null;
    const client = this.getClient();
    if (typeof client?.daemonOcrUpgrades !== "function") {
      return this._ocrUpgradesReport;
    }
    const report = await client.daemonOcrUpgrades().catch(() => null);
    if (this._unloaded) return null;
    if (report) {
      this._ocrUpgradesReport = report;
      this._settingTab?.refreshIfOpen();
    }
    if (!report || opts?.autoStart === false) {
      return report;
    }
    if (this.settings?._setup_complete === false) return report;
    if (this._ocrAutoUpgradeInFlight || this._ocrAutoUpgradePausedByUser) {
      return report;
    }
    // Shared exact plan list: incomplete plan yields [], never executed.
    const planKeys = exactDerivedOnlyKeys(report);
    if (planKeys.length === 0) {
      return report;
    }
    // Confirmation invariance: when the user confirmed a specific list,
    // execute only its intersection with the freshly fetched plan - keys
    // that newly appeared are never added, and any drift is surfaced.
    let keys = planKeys;
    if (opts?.confirmedKeys) {
      const confirmed = new Set(opts.confirmedKeys.filter(Boolean));
      const planSet = new Set(planKeys);
      keys = planKeys.filter((k) => confirmed.has(k));
      const dropped = [...confirmed].filter((k) => !planSet.has(k)).length;
      const added = planKeys.filter((k) => !confirmed.has(k)).length;
      if (dropped !== 0 || added !== 0) {
        const isZh = getActiveLang() === "zh";
        this._recordDaemonNotice(
          "ocr.auto_upgrade_plan",
          "warning",
          isZh
            ? `OCR 升级计划已变更——仅执行确认名单中仍可升级的 ${keys.length} 篇（${dropped} 篇已不在计划内，${added} 篇新出现未加入）。`
            : `OCR upgrade plan changed - executing only the ${keys.length} confirmed paper(s) still upgradable (${dropped} confirmed no longer in plan, ${added} new not added).`
        );
      }
      if (keys.length === 0) {
        return report;
      }
    }
    if (report.derived_only_count <= 0 || keys.length === 0) {
      return report;
    }
    if (
      (typeof client.isOperationActive === "function" &&
        client.isOperationActive() &&
        /^(action\.)?(ocr\.|index\.run$)/.test(
          client.activeOperationId ?? ""
        )) ||
      this.getActiveBackgroundTasks().some(
        (task) => task.kind === "ocr" || task.kind === "index"
      )
    ) {
      return report;
    }

    const sig = `${report.target_sig ?? report.target_engine_version}:${keys.join(",")}`;
    if (!opts?.forceRefresh && this._ocrAutoUpgradeAttemptedSig === sig) {
      return report;
    }

    this._ocrAutoUpgradeAttemptedSig = sig;
    this._ocrAutoUpgradeInFlight = true;
    const total = keys.length;
    this._ocrProgress = { current: 0, total, key: keys[0] ?? "" };
    this._settingTab?.refreshIfOpen();

    const BATCH_SIZE = 50;
    let completedBase = 0;
    let succeededCount = 0;
    let failedInRun = 0;
    let consecutiveHardFailures = 0;
    let cancelled = false;
    try {
      for (let i = 0; i < total; i += BATCH_SIZE) {
        if (this._unloaded || this._ocrAutoUpgradePausedByUser) {
          cancelled = true;
          break;
        }
        const chunk = keys.slice(i, i + BATCH_SIZE);
        const res = await client.runAction(
          {
            action_id: "ocr.rebuild_derived",
            scope: { kind: "papers", keys: chunk },
            confirm: "ocr.rebuild_derived",
          },
          {
            onEvent: (ev) => {
              if (ev.event === "cancelled") cancelled = true;
              // item_result and phase do not carry a count. Only paper
              // progress frames can advance the running batch.
              if (
                ev.event !== "progress" ||
                typeof ev.current !== "number" ||
                !Number.isSafeInteger(ev.current) ||
                ev.current <= 0 ||
                ev.current > chunk.length
              )
                return;
              const current = completedBase + ev.current;
              if (current <= this._ocrProgress.current) return;
              this._ocrProgress = {
                current,
                total,
                key: String(ev.item_id ?? this._ocrProgress.key),
              };
              this._scheduleThrottledSettingsRefresh();
            },
          }
        );
        const payload = (res.payload ?? {}) as {
          data?: { rebuilt?: string[]; failed?: string[]; skipped?: string[] };
          rebuilt?: string[];
          failed?: string[];
          skipped?: string[];
        };
        const dataObj = payload.data ?? payload;
        // Only keys the backend actually reports for this chunk count;
        // an ok flag without a rebuilt list is not evidence of success.
        const inChunk = (v: unknown) =>
          Array.isArray(v)
            ? v.filter((k) => chunk.includes(String(k))).length
            : 0;
        const rebuiltLen = inChunk(dataObj.rebuilt);
        const failedLen = inChunk(dataObj.failed);
        const skippedLen = inChunk(dataObj.skipped);

        succeededCount += rebuiltLen;
        failedInRun += failedLen + skippedLen;
        const settledCount =
          rebuiltLen +
          failedLen +
          (res.cancelled || cancelled ? 0 : skippedLen);
        completedBase = Math.max(
          this._ocrProgress.current,
          completedBase + Math.min(chunk.length, settledCount)
        );
        this._ocrProgress = {
          current: completedBase,
          total,
          key: chunk[chunk.length - 1] ?? "",
        };

        if (
          rebuiltLen > 0 &&
          typeof client.daemonTriggerAutoEmbed === "function"
        ) {
          void client.daemonTriggerAutoEmbed();
        }

        if (res.cancelled || cancelled) {
          cancelled = true;
          break;
        }
        // Only abort on repeated hard transport/process failures where zero items ran.
        if (
          !res.ok &&
          rebuiltLen === 0 &&
          failedLen === 0 &&
          skippedLen === 0
        ) {
          consecutiveHardFailures += 1;
          if (consecutiveHardFailures >= 2) {
            break;
          }
        } else {
          consecutiveHardFailures = 0;
        }
      }

      const refreshed = await client.daemonOcrUpgrades().catch(() => null);
      if (refreshed) {
        this._ocrUpgradesReport = refreshed;
      }
      if (!this._unloaded) {
        const isZh = getActiveLang() === "zh";
        const qCount = Number(refreshed?.quarantined_count ?? 0);
        if (cancelled) {
          this._recordDaemonNotice(
            "ocr.auto_upgrade",
            "info",
            isZh
              ? `已暂停 OCR 本地升级（已处理 ${completedBase}/${total} 篇，支持随时断点续升）`
              : `Paused local OCR upgrade (${completedBase}/${total} processed, resumable)`
          );
        } else {
          const incomplete = succeededCount < total;
          const message = t(
            incomplete
              ? "activity_ocr_upgrade_incomplete"
              : "activity_ocr_upgrade_done"
          )
            .replace("{current}", String(succeededCount))
            .replace("{total}", String(total));
          const quarantine =
            qCount > 0
              ? ` · ${t("activity_ocr_upgrade_quarantined").replace("{count}", String(qCount))}`
              : "";
          this._recordDaemonNotice(
            "ocr.auto_upgrade",
            incomplete || qCount > 0 ? "warning" : "info",
            message + quarantine
          );
        }
        this._settingTab?._refreshAllReadModels({ background: true });
      }
    } catch (e) {
      console.warn("PaperForge checkAndMaybeAutoUpgradeOcr failed:", e);
      if (!this._unloaded) {
        this._recordDaemonNotice(
          "ocr.auto_upgrade",
          "warning",
          t("activity_ocr_upgrade_incomplete")
            .replace("{current}", String(succeededCount))
            .replace("{total}", String(total))
        );
      }
    } finally {
      this._ocrAutoUpgradeInFlight = false;
      this._ocrProgress = { current: 0, total: 0, key: "" };
      this._emitStateChanged?.();
      this._settingTab?.refreshIfOpen();
    }
    return this._ocrUpgradesReport;
  }

  /** Zero-cost automatic self-heal for small numbers (1–5) of interrupted local OCR artifacts. */
  private async _maybeAutoHealIncompleteOcr(): Promise<void> {
    if (this._autoHealAttempted || this._unloaded) return;
    if (this.settings?._setup_complete === false) return;
    const client = this.getClient();
    if (
      typeof client?.isOperationActive === "function" &&
      client.isOperationActive()
    ) {
      return;
    }
    if (this.getActiveBackgroundTasks().length > 0) return;

    const cachedOcr = (
      this._settingTab as unknown as {
        _capabilityState?: Record<
          string,
          {
            reason?: { code?: string };
            action?: { primary?: { action_id?: string; scope_count?: number } };
          }
        >;
      } | null
    )?._capabilityState?.ocr;
    const env =
      cachedOcr ??
      (typeof client?.probe === "function"
        ? await client.probe("ocr").catch(() => null)
        : null);
    if (!env || this._unloaded) return;
    if (
      env.reason?.code !== "ocr.incomplete" ||
      env.action?.primary?.action_id !== "ocr.rebuild_derived"
    ) {
      return;
    }
    const count = Number(env.action?.primary?.scope_count ?? 0);
    if (count <= 0 || count > 5) return;
    if (
      client.isOperationActive() ||
      this.getActiveBackgroundTasks().length > 0
    ) {
      return;
    }

    this._autoHealAttempted = true;
    try {
      const res = await client.runAction({
        action_id: "ocr.rebuild_derived",
        scope: { kind: "all" },
        confirm: "ocr.rebuild_derived",
        follow: "auto",
      });
      // Success requires rebuilt evidence, not just an ok flag.
      const healPayload = (res.payload ?? {}) as {
        data?: { rebuilt?: unknown };
        rebuilt?: unknown;
      };
      const healData = healPayload.data ?? healPayload;
      const rebuiltLen = Array.isArray(healData.rebuilt)
        ? healData.rebuilt.length
        : 0;
      if (res.ok && rebuiltLen > 0 && !this._unloaded) {
        const isZh = getActiveLang() === "zh";
        this._recordDaemonNotice(
          "ocr.self_heal",
          "info",
          isZh
            ? `已自动补全 ${rebuiltLen} 篇中断的本地 OCR 结构产物（零费用）`
            : `Auto-repaired ${rebuiltLen} interrupted local OCR artifact(s) (zero cost)`
        );
        this._settingTab?._refreshAllReadModels({ background: true });
        this._settingTab?.refreshIfOpen();
      }
    } catch {
      /* silent best-effort self-heal */
    }
  }

  /** Zero-idle shared background activity projection for Companion / Base UI strips. */
  getActiveBackgroundTasks(): ActiveBackgroundTask[] {
    const tasks: ActiveBackgroundTask[] = [];
    const ocrBatch = () =>
      summarizeOcrBatch(this._ocrBatch, this._ocrProgress?.total ?? 0);
    const stageByJob = (this._indexStageByJob ??= new Map());
    for (const jid of [...stageByJob.keys()]) {
      if (!this._daemonJobs.has(jid)) stageByJob.delete(jid);
    }
    for (const dj of this._daemonJobs.values()) {
      const isRuntimeJob = dj.kind.startsWith("runtime.");
      const isIndexJob = dj.kind === "index.run" || dj.kind === "index";
      if (
        !isRuntimeJob &&
        !isIndexJob &&
        ![
          "sync",
          "upgrade.heal",
          "memory",
          "embed",
          "embed.model_install",
          "ocr",
          "ocr.rebuild_structure",
        ].includes(dj.kind)
      )
        continue;
      // Terminal jobs are never active work (and never show a stop action),
      // even if a stale snapshot still carries one.
      if (["succeeded", "failed", "cancelled"].includes(String(dj.status))) {
        continue;
      }
      const mappedKind: ActiveBackgroundTask["kind"] =
        dj.kind === "upgrade.heal"
          ? "heal"
          : isRuntimeJob
            ? "runtime"
            : isIndexJob
              ? "index"
              : dj.kind === "ocr" || dj.kind === "ocr.rebuild_structure"
                ? "ocr"
                : dj.kind === "embed" || dj.kind === "embed.model_install"
                  ? "embed"
                  : dj.kind === "memory"
                    ? "index"
                    : "sync";
      if (mappedKind !== "heal" && tasks.some((x) => x.kind === mappedKind)) {
        continue;
      }
      const tot = dj.total > 0 ? dj.total : undefined;
      const cur = dj.total > 0 ? dj.current : undefined;
      let livePhase: string | undefined;
      let showCounts = tot !== undefined;
      if (mappedKind === "heal") {
        livePhase = formatLiveTaskPhase(
          "upgrade.heal",
          dj.phase,
          cur,
          tot,
          dj.item_id
        );
      } else if (mappedKind === "sync" || mappedKind === "runtime") {
        livePhase = formatLiveTaskPhase(
          dj.kind,
          dj.phase,
          cur,
          tot,
          dj.item_id
        );
      } else if (mappedKind === "index") {
        livePhase =
          dj.kind === "memory"
            ? t("activity_memory")
            : formatIndexTaskPhase(dj.phase);
        // Daemon phase events carry no counts, so a phase change with identical
        // counts means the new stage has not reported yet — omit the stale denominator.
        const phaseNow = String(dj.phase ?? "");
        const prev = stageByJob.get(dj.job_id);
        const waitingForProgress = Boolean(
          prev &&
          prev.current === dj.current &&
          prev.total === dj.total &&
          (prev.phase !== phaseNow || prev.waitingForProgress)
        );
        showCounts = showCounts && !waitingForProgress;
        stageByJob.set(dj.job_id, {
          phase: phaseNow,
          current: dj.current,
          total: dj.total,
          waitingForProgress,
        });
      }
      const useGlobalOcr =
        mappedKind === "ocr" &&
        this._ocrAutoUpgradeInFlight &&
        this._ocrProgress.total > 0;
      tasks.push({
        kind: mappedKind,
        label:
          mappedKind === "heal"
            ? t("main_activity_heal")
            : mappedKind === "runtime"
              ? t("activity_runtime_updating") || "Updating compute engine"
              : mappedKind === "index"
                ? t("index_status_indexing") || "Indexing"
                : mappedKind === "ocr"
                  ? t(
                      useGlobalOcr ||
                        dj.kind === "ocr.rebuild_structure" ||
                        dj.phase === "render"
                        ? "activity_ocr_local_upgrade"
                        : "activity_ocr"
                    )
                  : mappedKind === "embed"
                    ? dj.status === "cancelling"
                      ? t("activity_pause_pending")
                      : dj.kind === "embed.model_install"
                        ? t("activity_model_install")
                        : t("activity_embed")
                    : t("activity_syncing") || "Syncing library",
        phase: livePhase,
        startedAt: dj.started_at > 0 ? dj.started_at * 1000 : undefined,
        current: useGlobalOcr
          ? this._ocrProgress.current
          : showCounts
            ? cur
            : undefined,
        total: useGlobalOcr
          ? this._ocrProgress.total
          : showCounts
            ? tot
            : undefined,
        progressPct:
          typeof dj.progress_pct === "number" &&
          Number.isFinite(dj.progress_pct)
            ? dj.progress_pct
            : useGlobalOcr &&
                typeof this._ocrProgress.progressPct === "number" &&
                Number.isFinite(this._ocrProgress.progressPct)
              ? this._ocrProgress.progressPct
              : undefined,
        key:
          mappedKind === "index" && !showCounts
            ? undefined
            : (useGlobalOcr ? this._ocrProgress.key : dj.item_id) || undefined,
        jobId: dj.job_id,
        pausable:
          dj.status !== "cancelling" && dj.kind !== "embed.model_install",
        ocrBatch: mappedKind === "ocr" ? ocrBatch() : undefined,
      });
    }
    if (
      this._ocrAutoUpgradeInFlight &&
      this._ocrProgress.total > 0 &&
      !tasks.some((x) => x.kind === "ocr")
    ) {
      tasks.push({
        kind: "ocr",
        label: t("activity_ocr_local_upgrade"),
        current: this._ocrProgress.current,
        total: this._ocrProgress.total,
        key: this._ocrProgress.key || undefined,
        ocrBatch: ocrBatch(),
      });
    }
    if (this._daemonUpdating && !tasks.some((x) => x.kind === "runtime")) {
      tasks.push({
        kind: "runtime",
        label: t("activity_daemon_updating") || "Updating local service",
      });
    }
    const sop = this.vaultStore?.activeStorageOp;
    if (sop && !tasks.some((x) => x.kind === "index")) {
      const opKey = String(sop.op ?? "");
      const opLabels: Record<string, string> = {
        cache_quarantine: "清理页面缓存",
        backups_quarantine: "清理历史备份",
        trash_move: "移入回收站",
        trash_restore: "还原回收站",
        trash_purge: "清空回收站",
        db_compact: "优化检索数据库",
      };
      tasks.push({
        kind: "index",
        label: opLabels[opKey] ?? "存储维护",
        current: Number(sop.done_files ?? 0) || undefined,
        total: Number(sop.total_files ?? 0) || undefined,
        startedAt:
          Number(sop.started_at ?? 0) > 0
            ? Number(sop.started_at) * 1000
            : undefined,
        jobId: String(sop.activity_id ?? sop.job_id ?? "") || undefined,
        pausable: false,
      });
    }
    if (this._autoSyncRunning && !tasks.some((x) => x.kind === "sync")) {
      tasks.push({
        kind: "sync",
        label: t("activity_syncing") || "Syncing library",
        phase: t("phase_sync_starting"),
        startedAt: this._syncStartedAt ?? undefined,
      });
    }
    // The daemon-claimed index/ocr run already projects above; only the
    // renderer-local fallback covers it when the daemon is absent.
    const daemonClaimsIndex = tasks.some((x) => x.kind === "index");
    const daemonClaimsOcr = tasks.some((x) => x.kind === "ocr");
    const active =
      this.getClient().activeOperationId?.replace(/^action\./, "") ?? "";
    const localIndex = this._indexRunLocal || active === "index.run";
    const localOcrOrIndexActive =
      this._ocrRunning || localIndex || active.startsWith("ocr.");
    const suppressedByDaemon =
      daemonClaimsOcr || (daemonClaimsIndex && localIndex);
    if (localOcrOrIndexActive && suppressedByDaemon) {
      // Single running OCR/index: enrich daemon task with fresher local stream
      // progressPct/key instead of projecting a duplicate second row ("运行中 · 2").
      const prog = this._ocrProgress;
      const existing = tasks.find((x) =>
        daemonClaimsOcr ? x.kind === "ocr" : x.kind === "index"
      );
      if (existing && prog) {
        if (
          typeof prog.progressPct === "number" &&
          Number.isFinite(prog.progressPct) &&
          (existing.progressPct === undefined ||
            prog.progressPct > existing.progressPct)
        ) {
          existing.progressPct = prog.progressPct;
        }
        if (!existing.key && prog.key) {
          existing.key = prog.key;
        }
      }
    } else if (localOcrOrIndexActive && !suppressedByDaemon) {
      const prog = this._ocrProgress;
      tasks.push({
        kind: localIndex ? "index" : "ocr",
        label: localIndex
          ? t("index_status_indexing") || "Indexing"
          : t("activity_ocr") || "Parsing fulltext",
        current: prog?.total > 0 ? prog.current : undefined,
        total: prog?.total > 0 ? prog.total : undefined,
        progressPct:
          typeof prog?.progressPct === "number" &&
          Number.isFinite(prog.progressPct)
            ? prog.progressPct
            : undefined,
        key: prog?.key || undefined,
        ocrBatch: localIndex ? undefined : ocrBatch(),
      });
    }
    if (active.startsWith("memory.") && !daemonClaimsIndex) {
      tasks.push({ kind: "index", label: t("activity_memory") });
    }
    if (active.startsWith("embed.") && !tasks.some((x) => x.kind === "embed")) {
      const ep = this._embedProgress;
      tasks.push({
        kind: "embed",
        label: t("activity_embed") || "Building embeddings",
        current: ep?.total > 0 ? ep.current : undefined,
        total: ep?.total > 0 ? ep.total : undefined,
        key: ep?.key || undefined,
      });
    }
    if (this._localFetchTask) {
      const ft = this._localFetchTask;
      const isZh = getActiveLang() === "zh";
      tasks.push({
        kind: "sync",
        label: isZh ? "补抓 PDF" : "Fetching PDFs",
        phase: ft.phase,
        current: ft.current,
        total: ft.total,
        key: ft.key,
        startedAt: ft.startedAt,
        pausable: false,
      });
    }
    return tasks;
  }

  setLocalFetchTask(
    task: {
      current: number;
      total: number;
      phase?: string;
      key?: string;
    } | null
  ): void {
    if (!task) {
      this._localFetchTask = null;
    } else {
      this._localFetchTask = {
        ...task,
        startedAt: this._localFetchTask?.startedAt ?? Date.now(),
      };
    }
    this._syncFloatingOrb();
    this._emitStateChanged([], false, true);
  }

  beginFetchBatch(
    items: Array<{
      id: string;
      query: string;
      title: string;
      doi?: string;
      targetZoteroKey?: string;
    }>,
    opts?: { openDetails?: boolean; label?: string }
  ): void {
    this._floatingOrb?.beginExternalFetchBatch(items, opts);
  }

  updateFetchBatchItem(
    id: string,
    patch: {
      stage?:
        | "searching"
        | "downloading"
        | "unlocking"
        | "done"
        | "needs_login"
        | "failed";
      source?: string;
      statusText?: string;
      stepLabel?: string;
      nextActionHint?: string;
      error?: string;
      manualUrl?: string;
      localPdfPath?: string;
      resolvedKey?: string;
    }
  ): void {
    this._floatingOrb?.updateExternalFetchItem(id, patch);
  }

  finishFetchBatch(summary: {
    total: number;
    ok: number;
    needsLogin: number;
    failed: number;
    onUnlockChrome?: () => void;
    onRetryFailed?: () => void;
  }): void {
    this._floatingOrb?.finishExternalFetchBatch(summary);
  }

  isOcrRunningForKey(key: string): boolean {
    const clean = String(key ?? "").trim();
    if (!clean) return false;
    if (this._ocrRunning && this._ocrProgress?.key === clean) return true;
    if (this._activeIndexBatchKeys?.has(clean)) return true;
    const batchItem = this._ocrBatch?.items.get(clean);
    if (
      batchItem &&
      batchItem.phase !== "done" &&
      batchItem.phase !== "failed" &&
      !this._ocrBatch?.settled.has(clean)
    ) {
      return true;
    }
    for (const dj of this._daemonJobs?.values() ?? []) {
      if (
        ["succeeded", "failed", "cancelled"].includes(String(dj.status ?? ""))
      ) {
        continue;
      }
      const isIndexLike =
        dj.kind === "ocr" ||
        dj.kind === "ocr.rebuild_structure" ||
        dj.kind === "embed" ||
        dj.kind === "index" ||
        dj.kind === "index.run" ||
        dj.kind === "memory";
      if (!isIndexLike) continue;
      if (dj.item_id === clean) return true;
      const djRec = dj as unknown as {
        priority_key?: unknown;
        argv?: unknown;
        keys?: unknown;
      };
      if (djRec.priority_key === clean) return true;
      if (Array.isArray(djRec.keys) && djRec.keys.includes(clean)) return true;
      if (Array.isArray(djRec.argv) && djRec.argv.includes(clean)) return true;
    }
    return this.getActiveBackgroundTasks().some(
      (t) =>
        (t.kind === "ocr" || t.kind === "embed" || t.kind === "index") &&
        (t.key === clean ||
          Boolean(
            t.ocrBatch?.items?.some(
              (it) =>
                it.key === clean && it.phase !== "done" && it.phase !== "failed"
            )
          ))
    );
  }

  private async _cancelBackgroundTask(
    task: ActiveBackgroundTask
  ): Promise<boolean> {
    if (task.kind === "ocr") {
      return this._cancelOcrBackgroundTask(task);
    }
    if (task.kind === "embed") {
      if (
        task.jobId &&
        typeof this.getClient().daemonCancelJob === "function"
      ) {
        try {
          const res = await this.getClient().daemonCancelJob(task.jobId);
          if (res?.ok) {
            pfNotify(this, t("activity_pause_pending"));
            return true;
          }
        } catch (e) {
          console.warn("PaperForge daemonCancelJob failed:", e);
        }
      }
      await this.pauseEmbedBuild();
      return true;
    }
    if (task.jobId && typeof this.getClient().daemonCancelJob === "function") {
      try {
        const res = await this.getClient().daemonCancelJob(task.jobId);
        if (res?.ok) {
          pfNotify(this, t("activity_pause_pending"));
          return true;
        }
        pfNotify(this, t("activity_pause_failed"));
        return false;
      } catch (e) {
        console.warn("PaperForge daemonCancelJob failed:", e);
        pfNotify(this, t("activity_pause_failed"));
        return false;
      }
    }
    if (this._cancelOwnedLocalStream(task)) {
      pfNotify(this, t("activity_pause_pending"));
      return true;
    }
    pfNotify(this, t("activity_pause_failed"));
    return false;
  }

  private _emitStateChanged(
    changedKeys: string[] = [],
    assetsChanged = false,
    progressOnly = false
  ): void {
    this._updateStatusBar();
    if (!progressOnly) void this.refreshAgentPresence({ minIntervalMs: 1000 });
    const ws = (
      this.app as unknown as {
        workspace?: { trigger?: (name: string, data?: unknown) => void };
      }
    )?.workspace;
    if (typeof ws?.trigger === "function") {
      ws.trigger("paperforge:state-changed", {
        snapshot: this._baseSnapshotCache,
        changedKeys,
        assetsChanged,
        progressOnly,
        seq: this._baseSnapshotCache?.seq,
      });
    }
  }

  getAgentPresence(): AgentPresenceSnapshotDto | null {
    return this._agentPresence;
  }

  refreshAgentPresence(opts?: {
    minIntervalMs?: number;
  }): Promise<AgentPresenceSnapshotDto | null> {
    if (this._unloaded) return Promise.resolve(null);
    if (this._agentPresenceInFlight) return this._agentPresenceInFlight;
    const minIntervalMs = opts?.minIntervalMs ?? 0;
    const now = Date.now();
    if (
      minIntervalMs > 0 &&
      this._lastAgentPresenceAt > 0 &&
      now - this._lastAgentPresenceAt < minIntervalMs
    ) {
      return Promise.resolve(this._agentPresence);
    }
    this._lastAgentPresenceAt = now;
    const vaultBase =
      (this.app?.vault?.adapter as unknown as { basePath?: string } | undefined)
        ?.basePath ?? "";
    let work!: Promise<AgentPresenceSnapshotDto | null>;
    work = (async (): Promise<AgentPresenceSnapshotDto | null> => {
      try {
        const next = await this.getClient().getAgentSessions(
          vaultBase || undefined
        );
        if (this._unloaded) return null;
        this._lastAgentPresenceAt = Date.now();
        const prevSig = this._agentPresence
          ? JSON.stringify(this._agentPresence)
          : null;
        const nextSig = JSON.stringify(next);
        this._agentPresence = next;
        this._updateAgentStatusBar();
        if (prevSig !== nextSig) {
          const ws = (
            this.app as unknown as {
              workspace?: { trigger?: (name: string, data?: unknown) => void };
            }
          )?.workspace;
          if (typeof ws?.trigger === "function") {
            ws.trigger("paperforge:agent-presence-changed", {
              presence: next,
            });
          }
        }
        return next;
      } catch {
        return this._agentPresence;
      } finally {
        if (this._agentPresenceInFlight === work) {
          this._agentPresenceInFlight = null;
        }
      }
    })();
    this._agentPresenceInFlight = work;
    return work;
  }

  private _formatAgentToolBadgeLabel(toolName: string, isZh: boolean): string {
    const clean = String(toolName || "").trim();
    if (!clean) return "";
    if (
      clean === "paperforge_annotate_batch" ||
      clean === "paperforge_annotations"
    ) {
      return isZh ? "批注中" : "Annotating";
    }
    if (clean === "paperforge_read_paper") {
      return isZh ? "阅读中" : "Reading";
    }
    if (
      clean === "paperforge_search" ||
      clean === "paperforge_library_query" ||
      clean === "paperforge_retrieve"
    ) {
      return isZh ? "检索中" : "Searching";
    }
    if (
      clean === "paperforge_log_write" ||
      clean === "paperforge_memory_refine"
    ) {
      return isZh ? "记录中" : "Writing";
    }
    if (clean === "paperforge_job") {
      return isZh ? "任务调度中" : "Running job";
    }
    if (clean === "paperforge_brief") {
      return isZh ? "同步上下文" : "Syncing";
    }
    return clean;
  }

  private _ensureAgentStatusBarPill(doc: Document): HTMLElement {
    if (this._agentStatusBarEl) return this._agentStatusBarEl;
    const pill = doc.createElement("span");
    pill.className = "pf-status-agent-pill pf-is-hidden";
    pill.setAttribute("data-pf-testid", "pf-status-agent-pill");
    pill.setAttribute("role", "button");
    pill.setAttribute("tabindex", "0");
    pill.addEventListener("click", (ev: MouseEvent) => {
      ev.stopPropagation();
      this._closeStatusPopover();
      this.openModuleSettings("agent");
    });
    pill.addEventListener("keydown", (ev: KeyboardEvent) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        ev.stopPropagation();
        this._closeStatusPopover();
        this.openModuleSettings("agent");
      }
    });
    this._agentStatusBarEl = pill;
    return pill;
  }

  private _updateAgentStatusBar(): void {
    const parent = this._statusBarEl;
    const doc = parent?.ownerDocument ?? this._agentStatusBarEl?.ownerDocument;
    if (!doc) return;
    const presence = this._agentPresence;
    if (
      !presence ||
      presence.total_active <= 0 ||
      presence.active_sessions.length === 0
    ) {
      if (this._agentStatusBarEl) {
        this._agentStatusBarEl.classList.add("pf-is-hidden");
        this._agentStatusBarEl.textContent = "";
      }
      return;
    }

    const el = this._ensureAgentStatusBarPill(doc);
    if (parent && el.parentElement !== parent) {
      parent.appendChild(el);
    }

    const isZh = getActiveLang() === "zh";
    const primary = presence.active_sessions[0];
    const clientLabel = formatAgentClientName(primary.client_name);
    const activity = primary.current_tool
      ? this._formatAgentToolBadgeLabel(primary.current_tool, isZh)
      : "";
    const text = activity
      ? `${clientLabel} · ${activity}`
      : presence.total_active > 1
        ? `${clientLabel} +${presence.total_active - 1}`
        : clientLabel;

    el.classList.remove("pf-is-hidden");
    el.textContent = "";
    const dot = doc.createElement("span");
    dot.className = "pf-status-agent-dot";
    const label = doc.createElement("span");
    label.className = "pf-status-agent-label";
    label.textContent = text;
    el.appendChild(dot);
    el.appendChild(label);
    const tip = t("agent_statusbar_tooltip").replace("{client}", clientLabel);
    el.setAttribute("title", tip);
    el.setAttribute("aria-label", tip);
  }

  private _notifySettingTabDaemonSwapFinished(): void {
    (
      this._settingTab as unknown as {
        onDaemonSwapFinished?: () => void;
      } | null
    )?.onDaemonSwapFinished?.();
  }

  private _resolvePaperByPath(
    filePath: string
  ): import("./client/paperforge-client").BasePaperRowDto | null {
    const normPath = (p: string | undefined): string => {
      let s = (p || "").trim().replace(/\\/g, "/");
      // Snapshot pdf_path is stored as a wikilink, sometimes with an alias.
      const wiki = /^\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|.*)?\]\]$/.exec(s);
      if (wiki) s = wiki[1].trim();
      if (s.startsWith("./")) s = s.slice(2);
      if (s.startsWith("/")) s = s.slice(1);
      try {
        s = decodeURI(s);
      } catch {
        // Keep raw path on malformed escapes.
      }
      return s;
    };
    const norm = normPath(filePath);
    if (!norm) return null;
    const rows = this._baseSnapshotCache?.rows;
    if (!rows) return null;
    const values = Object.values(rows);
    const exactMatches = values.filter(
      (row) =>
        normPath(row.main_note_path) === norm || normPath(row.pdf_path) === norm
    );
    if (exactMatches.length > 1) return null; // ambiguous ownership: fail closed
    if (exactMatches.length === 1) return exactMatches[0];

    // Workspace PDFs are named `<zotero_key>.pdf` when no locator is stored.
    // Only allow this fallback under controlled PaperForge/literature roots;
    // a same-named PDF in an unrelated notes folder must never be claimed.
    const base = norm.split("/").pop() ?? "";
    if (!/\.pdf$/i.test(base)) return null;
    const settings = (
      this as unknown as {
        settings?: {
          literature_dir?: string;
          resources_dir?: string;
          system_dir?: string;
        };
      }
    ).settings;
    const controlledRoots = Array.from(
      new Set(
        [
          settings?.literature_dir?.trim(),
          settings?.resources_dir?.trim(),
          settings?.system_dir?.trim(),
          "Literature",
          "Resources",
          "System",
          ".paperforge",
        ]
          .filter((d): d is string => Boolean(d))
          .map((d) => normPath(d).replace(/^\/+|\/+$/g, ""))
          .filter(Boolean)
      )
    );
    const inControlledRoot = controlledRoots.some(
      (root) => norm === root || norm.startsWith(`${root}/`)
    );
    if (!inControlledRoot) return null;
    const stem = base.slice(0, -4).toLowerCase();
    const fallbackMatches = values.filter(
      (row) => Boolean(row.zotero_key) && row.zotero_key.toLowerCase() === stem
    );
    if (fallbackMatches.length !== 1) return null; // none or ambiguous: fail closed
    return fallbackMatches[0];
  }

  /** Resolve a protocol `key` (zotero key, citation key, or DOI) to the
   * canonical zotero key: snapshot first, then backend paper-lookup. */
  private async _resolveProtocolPaperKey(key: string): Promise<string> {
    const k = (key || "").trim();
    if (!k) return k;
    const rows = this._baseSnapshotCache?.rows;
    if (rows?.[k]) return k;
    if (rows) {
      const lower = k.toLowerCase();
      for (const row of Object.values(rows)) {
        if (
          row.zotero_key === k ||
          row.citation_key === k ||
          row.citation_key?.toLowerCase() === lower
        ) {
          return row.zotero_key;
        }
      }
    } else {
      try {
        await this.refreshBaseSnapshot();
      } catch {
        // Backend lookup below is the fallback.
      }
      const fresh = this._baseSnapshotCache?.rows;
      if (fresh?.[k]) return k;
      if (fresh) {
        const lower = k.toLowerCase();
        for (const row of Object.values(fresh)) {
          if (
            row.zotero_key === k ||
            row.citation_key === k ||
            row.citation_key?.toLowerCase() === lower
          ) {
            return row.zotero_key;
          }
        }
      }
    }
    try {
      const resolved = await this.getClient().resolvePaperKeyByQuery(k);
      if (resolved) return resolved;
    } catch {
      // Keep the raw key; the target view surfaces not-found feedback.
    }
    return k;
  }

  private _recordDaemonNotice(
    id: string,
    level: string,
    message: string
  ): void {
    const cleanMsg = String(message || "").trim();
    if (!cleanMsg) return;
    this._recentDaemonNotices = [
      { id, level, message: cleanMsg, at: Date.now() },
      ...this._recentDaemonNotices.filter((x) => x.id !== id),
    ].slice(0, 5);
    this._updateStatusBar();
  }

  private _closeStatusPopover(): void {
    if (this._statusPopoverRefreshTimer) {
      clearTimeout(this._statusPopoverRefreshTimer);
      this._statusPopoverRefreshTimer = null;
    }
    this._statusPopoverCleanup?.();
    this._statusPopoverCleanup = null;
    this._statusPopoverEl?.remove();
    this._statusPopoverEl = null;
  }

  private _buildActivityPopoverProps(opts?: {
    compact?: boolean;
  }): ActivityPopoverProps {
    const compact = Boolean(opts?.compact);
    const closeSurface = () => {
      this._closeStatusPopover();
      if (compact) this._floatingOrb?.closePopover();
    };
    const isZh = getActiveLang() === "zh";
    const tasks = this.getActiveBackgroundTasks();
    const settingCapState = (
      this._settingTab as unknown as {
        _capabilityState?: Record<string, ProbeEnvelope>;
      } | null
    )?._capabilityState;
    const savedCapState = this.settings?.capabilityState as
      | Record<string, ProbeEnvelope>
      | undefined;
    const capState = settingCapState ?? savedCapState;
    const libPaperCount = capState?.library?.details?.paper_count;
    const paperCount = this._baseSnapshotCache?.rows
      ? Object.keys(this._baseSnapshotCache.rows).length
      : typeof libPaperCount === "number"
        ? libPaperCount
        : null;

    const ocrEnv = capState?.ocr;
    const migrating =
      this._upgradePlanCache?.manifest_state?.heavy_cutover_pending;
    const counts = ocrEnv?.ocr_counts;
    const ocrIncompleteCount =
      !migrating && ocrEnv?.reason?.code === "ocr.incomplete"
        ? Math.max(1, Number(ocrEnv.action?.primary?.scope_count ?? 1))
        : 0;
    const rustOcrReport = this._ocrUpgradesReport ?? null;
    const snapRowsArr = this._baseSnapshotCache?.rows
      ? Object.values(this._baseSnapshotCache.rows)
      : null;
    let snapWithPdf = 0;
    let snapNoPdf = 0;
    let snapOcrDone = 0;
    let snapIndexed = 0;
    let snapPendingVec = 0;
    let snapNeedsRepair = 0;
    if (snapRowsArr && snapRowsArr.length > 0) {
      for (const r of snapRowsArr) {
        const missingPdf = isPaperMissingPdf(r);
        const ocrDone = !missingPdf && r.ocr_status === "done";
        const hasValidVec = (r.valid_vector_count ?? 0) > 0;
        const derivedStatus =
          r.index_status &&
          !(r.index_status === "indexed_text_only" && hasValidVec)
            ? r.index_status
            : missingPdf
              ? "no_pdf"
              : r.ocr_status === "done" || hasValidVec
                ? hasValidVec
                  ? "indexed"
                  : "indexed_text_only"
                : "pdf_only";
        if (missingPdf) snapNoPdf += 1;
        else snapWithPdf += 1;
        if (ocrDone) snapOcrDone += 1;
        if (!missingPdf && derivedStatus === "indexed") snapIndexed += 1;
        else if (!missingPdf && derivedStatus === "needs_repair")
          snapNeedsRepair += 1;
        else if (!missingPdf && derivedStatus === "indexed_text_only")
          snapPendingVec += 1;
      }
    }
    const ocrOnCur = Number(ocrEnv?.pipeline_version_summary?.on_current ?? 0);
    const ocrTot =
      snapRowsArr && snapRowsArr.length > 0
        ? snapWithPdf
        : (counts?.with_pdf ??
          Math.max(
            Number(
              ocrEnv?.asset_refresh?.total_papers ??
                ocrEnv?.pipeline_version_summary?.total ??
                0
            ),
            Number(rustOcrReport?.ocr_atoms?.total ?? 0)
          ));
    // Summary must match the executable plan: with a complete Rust plan the
    // exact derived_only_keys list is the only upgradable count; an
    // incomplete plan's partial count must not be presented as actionable.
    const derivedKeysExact = exactDerivedOnlyKeys(rustOcrReport);
    const ocrLocalUp =
      rustOcrReport?.plan_complete === true
        ? derivedKeysExact.length
        : rustOcrReport?.plan_complete === false
          ? 0
          : (counts?.local_rebuildable ??
            Math.max(
              Number(
                ocrEnv?.asset_refresh?.local_rebuildable ??
                  ocrEnv?.pipeline_version_summary?.stale ??
                  0
              ),
              Number(rustOcrReport?.derived_only_count ?? 0)
            ));
    const ocrHistDone = Number(ocrEnv?.historical_activity?.current ?? 0);
    const ocrParsedTotal =
      snapRowsArr && snapRowsArr.length > 0
        ? snapOcrDone
        : counts
          ? counts.parsed
          : ocrTot > 0
            ? Math.min(
                ocrTot,
                Math.max(ocrOnCur + ocrLocalUp, ocrHistDone, ocrOnCur)
              )
            : Math.max(ocrOnCur + ocrLocalUp, ocrHistDone, ocrOnCur);
    const ocrReason = String(ocrEnv?.reason?.code ?? "");
    let ocrStatusText: string | null = null;
    let ocrStatusTone: "idle" | "warn" = "idle";
    if (migrating) {
      ocrStatusText = t("ocr_legacy_migration_pending");
      ocrStatusTone = "warn";
    } else if (
      ocrReason === "ocr.unconfigured" ||
      ocrEnv?.user_state === "setup_required" ||
      ocrEnv?.user_state === "not_enabled"
    ) {
      ocrStatusText = isZh ? "未配置" : "Not configured";
    } else if (ocrReason === "ocr.failed") {
      ocrStatusText = isZh ? "部分解析异常" : "Some parses failed";
      ocrStatusTone = "warn";
    } else if (ocrTot > 0) {
      ocrStatusText = isZh
        ? `已解析 ${ocrParsedTotal}/${ocrTot} 篇${ocrLocalUp > 0 ? ` · ${ocrLocalUp} 篇可升级` : ""}`
        : `${ocrParsedTotal}/${ocrTot} parsed${ocrLocalUp > 0 ? ` · ${ocrLocalUp} upgradable` : ""}`;
    }

    const effNoPdf =
      snapRowsArr && snapRowsArr.length > 0 ? snapNoPdf : (counts?.no_pdf ?? 0);
    if (!migrating && effNoPdf > 0) {
      ocrStatusText = [
        ocrStatusText,
        isZh ? `${effNoPdf} 篇无 PDF` : `${effNoPdf} without PDF`,
      ]
        .filter(Boolean)
        .join(" · ");
    }
    const memEnv = capState?.memory;
    const memReason = String(memEnv?.reason?.code ?? "");
    const memBuild = memEnv?.details?.build_state;
    const memStatus = String(memBuild?.status ?? "");
    const local =
      this.settings?.local_embedding_enabled &&
      this.settings.vector_db_provider_type === "onnx_local"
        ? this._lastLocalStatus
        : null;
    const embedPaused =
      !tasks.some((x) => x.kind === "embed") &&
      (local
        ? local.paused === true && local.pause_reason !== "interrupted"
        : memStatus === "paused");
    let embedStatusText: string | null = null;
    let embedStatusTone: "idle" | "warn" | "paused" = embedPaused
      ? "paused"
      : "idle";
    if (local?.download_interrupted || local?.pause_reason === "interrupted") {
      embedStatusText = t("activity_interrupted");
      embedStatusTone = "warn";
    } else if (local?.status === "error") {
      embedStatusText = t("activity_embed_failed");
      embedStatusTone = "warn";
    } else if (
      local?.status === "downloading" ||
      local?.active_job_kind === "embed.model_install"
    ) {
      embedStatusText = t("activity_model_install");
    } else if (
      local?.active_job_kind === "embed" ||
      Number(local?.external_build_pid) > 0
    ) {
      embedStatusText = t("activity_embed");
    } else if (local?.status === "not_installed") {
      embedStatusText = isZh ? "模型尚未安装" : "Model not installed";
    } else if (local?.ocr_done === 0) {
      embedStatusText = isZh
        ? "暂无可索引的 OCR 文献"
        : "No eligible OCR papers";
    } else if (local && Number(local.pending_papers) > 0) {
      embedStatusText = isZh
        ? `${local.pending_papers} 篇待索引`
        : `${local.pending_papers} pending`;
    } else if (
      local?.model_ready &&
      Number(local.ocr_done) > 0 &&
      local.pending_papers === 0
    ) {
      if (
        snapRowsArr &&
        snapRowsArr.length > 0 &&
        (snapNeedsRepair > 0 || snapPendingVec > 0)
      ) {
        const parts = [
          isZh ? `已索引 ${snapIndexed} 篇` : `${snapIndexed} indexed`,
        ];
        if (snapPendingVec > 0) {
          parts.push(
            isZh ? `${snapPendingVec} 篇待补` : `${snapPendingVec} pending`
          );
        }
        if (snapNeedsRepair > 0) {
          parts.push(
            isZh
              ? `待修复 ${snapNeedsRepair}`
              : `${snapNeedsRepair} need repair`
          );
          embedStatusTone = "warn";
        }
        embedStatusText = parts.join(" · ");
      } else {
        embedStatusText = isZh
          ? `已索引 ${local.embedded_papers ?? local.ocr_done} 篇`
          : `${local.embedded_papers ?? local.ocr_done} indexed`;
      }
    } else if (memStatus === "interrupted" && !local) {
      embedStatusText = t("activity_interrupted");
      embedStatusTone = "warn";
    } else if (memStatus === "failed") {
      embedStatusText = t("activity_embed_failed");
      embedStatusTone = "warn";
    } else if (
      memReason === "memory.unconfigured" ||
      memEnv?.user_state === "setup_required" ||
      memEnv?.user_state === "not_enabled"
    ) {
      embedStatusText = isZh ? "未配置" : "Not configured";
    } else if (memReason === "memory.index_stale") {
      embedStatusText = isZh ? "待重建" : "Rebuild needed";
      embedStatusTone = "warn";
    } else if (memReason === "memory.model_mismatch") {
      embedStatusText = isZh
        ? "模型已变更 · 待重建"
        : "Model changed · Rebuild needed";
      embedStatusTone = "warn";
    } else if (
      snapRowsArr &&
      (snapOcrDone > 0 || snapIndexed > 0 || snapNeedsRepair > 0)
    ) {
      const parts: string[] = [];
      if (snapPendingVec > 0 && snapOcrDone > 0) {
        parts.push(
          isZh
            ? `已索引 ${snapIndexed}/${snapOcrDone} 篇`
            : `${snapIndexed}/${snapOcrDone} indexed`
        );
        parts.push(
          isZh ? `${snapPendingVec} 篇待补` : `${snapPendingVec} pending`
        );
      } else {
        parts.push(
          isZh ? `已索引 ${snapIndexed} 篇` : `${snapIndexed} indexed`
        );
      }
      if (snapNeedsRepair > 0) {
        parts.push(
          isZh ? `待修复 ${snapNeedsRepair}` : `${snapNeedsRepair} need repair`
        );
        embedStatusTone = "warn";
      }
      embedStatusText = parts.join(" · ");
    } else if (
      memStatus === "completed" &&
      typeof memBuild?.total === "number" &&
      memBuild.total > 0
    ) {
      const cur =
        typeof memBuild.current === "number"
          ? memBuild.current
          : memBuild.total;
      embedStatusText = isZh
        ? `已索引 ${cur}/${memBuild.total} 篇`
        : `${cur}/${memBuild.total} indexed`;
    }

    return {
      isZh,
      paperCount,
      tasks,
      syncErrorMessage: this._lastAutoSyncError?.message ?? null,
      ocrIncompleteCount,
      ocrStatusText,
      ocrStatusTone,
      embedPaused,
      embedStatusText,
      embedStatusTone,
      feed: this._recentDaemonNotices,
      feedFilter: this._statusPopoverFilter,
      compact,
      onFeedFilterChange: (next) => {
        this._statusPopoverFilter = next;
        this._refreshStatusPopoverIfOpen();
        this._floatingOrb?.update();
      },
      onPauseAll: () => {
        void this.pauseAllBackgroundTasks();
      },
      onPauseEmbed: () => {
        void this.pauseEmbedBuild();
      },
      onResumeEmbed: () => {
        void this.resumeEmbedBuild();
      },
      ocrPaused:
        this._ocrAutoUpgradePausedByUser && !this._ocrAutoUpgradeInFlight,
      onResumeOcr: () => {
        this.resumeAutoOcrUpgrade().catch((e) => {
          console.warn("PaperForge OCR resume failed:", e);
          pfNotify(this, t("activity_resume_failed"));
        });
      },
      onPauseOcr: (jid) => {
        // "" = local-stream OCR task (no daemon job); the helper re-checks
        // ownership and replies with feedback either way.
        this._cancelOcrBackgroundTask({
          kind: "ocr",
          label: t("activity_ocr") || "Parsing fulltext",
          jobId: jid || undefined,
        }).catch((e) => {
          console.warn("PaperForge OCR cancel failed:", e);
          pfNotify(this, t("activity_pause_failed"));
        });
      },
      onCancelTask: (task) => {
        this._cancelBackgroundTask(task).catch((e) => {
          console.warn("PaperForge task cancel failed:", e);
          pfNotify(this, t("activity_pause_failed"));
        });
      },
      onRepairOcr: () => {
        closeSurface();
        void this.triggerLocalOcrRepair();
      },
      onSyncNow: () => {
        closeSurface();
        this.triggerManualSync();
      },
      onClearFeed: () => {
        this._recentDaemonNotices = [];
        this._lastAutoSyncError = null;
        this._updateStatusBar();
        closeSurface();
        this._syncFloatingOrb();
      },
      onOpenCompanion: () => {
        closeSurface();
        void PaperForgeStatusView.open(this as any);
      },
      onOpenHub: () => {
        closeSurface();
        void this.openLiteratureBase();
      },
      onOpenSettings: (moduleId) => {
        closeSurface();
        // Reuse the canonical module entry point: setting the fields by
        // hand and then opening the control center used to clobber the
        // module selection back to the overview.
        if (moduleId) {
          this.openModuleSettings(moduleId);
        } else {
          this.openSettingsControlCenter();
        }
      },
    };
  }

  private _refreshStatusPopoverIfOpen(force = false, throttle = false): void {
    if (!this._statusPopoverEl) return;
    const now = Date.now();
    if (!force && throttle && now - this._lastStatusPopoverRefreshAt < 200) {
      if (!this._statusPopoverRefreshTimer) {
        this._statusPopoverRefreshTimer = setTimeout(
          () => {
            this._statusPopoverRefreshTimer = null;
            this._refreshStatusPopoverIfOpen(true, true);
          },
          200 - (now - this._lastStatusPopoverRefreshAt)
        );
      }
      return;
    }
    this._lastStatusPopoverRefreshAt = now;
    const pop = this._statusPopoverEl;
    if (!pop) return;
    const tasks = this.getActiveBackgroundTasks();
    if (throttle && updateActivityProgress(pop, tasks)) return;
    renderActivityPopover(pop, this._buildActivityPopoverProps());
  }

  toggleActivityCenter(anchorEl?: HTMLElement): void {
    const anchor = anchorEl ?? this._statusBarEl;
    if (this._statusPopoverEl) {
      const sameAnchor =
        this._statusPopoverEl.dataset.pfAnchor ===
        (anchor?.getAttribute("data-pf-testid") || "statusbar");
      this._closeStatusPopover();
      if (sameAnchor || !anchorEl) return;
    }
    const doc =
      anchor?.ownerDocument ??
      (typeof document !== "undefined" ? document : null);
    if (!doc?.body) return;

    const pop = doc.createElement("div");
    pop.className = "pf-status-popover";
    pop.setAttribute("data-pf-testid", "pf-status-popover");
    pop.setAttribute("role", "dialog");
    pop.dataset.pfAnchor =
      anchor?.getAttribute("data-pf-testid") || "statusbar";

    if (anchorEl && typeof anchorEl.getBoundingClientRect === "function") {
      const rect = anchorEl.getBoundingClientRect();
      const winW = doc.defaultView?.innerWidth ?? 1280;
      const winH = doc.defaultView?.innerHeight ?? 800;
      const popW = 368;
      const left = Math.max(12, Math.min(rect.left, winW - popW - 12));
      const top = Math.min(rect.bottom + 8, winH - 360);
      pop.style.left = `${Math.round(left)}px`;
      pop.style.top = `${Math.max(12, Math.round(top))}px`;
      pop.classList.add("pf-pop-anchored");
    }

    doc.body.appendChild(pop);
    this._statusPopoverEl = pop;
    this._lastLocalStatus = null;
    this._refreshLocalActivity();
    this._refreshStatusPopoverIfOpen(true);
    const tabMeta = this._settingTab as unknown as {
      _capabilityState?: Record<string, ProbeEnvelope> | null;
      _readModelsDirty?: boolean;
      _refreshAllReadModels?: (opts?: {
        silent?: boolean;
        background?: boolean;
        allowClosed?: boolean;
      }) => void;
    } | null;
    if (
      tabMeta &&
      typeof tabMeta._refreshAllReadModels === "function" &&
      (!tabMeta._capabilityState ||
        Object.keys(tabMeta._capabilityState).length === 0 ||
        tabMeta._readModelsDirty)
    ) {
      tabMeta._refreshAllReadModels({ silent: true, allowClosed: true });
    }
    if (this._baseSnapshotCache == null) {
      void refreshBaseSnapshotLogged(this, [], "popover.open");
    }

    const onDocDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      if (
        pop.contains(target) ||
        anchor?.contains(target) ||
        this._statusBarEl?.contains(target)
      ) {
        return;
      }
      this._closeStatusPopover();
    };
    const onDocKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") this._closeStatusPopover();
    };
    doc.addEventListener("mousedown", onDocDown);
    doc.addEventListener("keydown", onDocKey);
    this._statusPopoverCleanup = () => {
      doc.removeEventListener("mousedown", onDocDown);
      doc.removeEventListener("keydown", onDocKey);
    };
  }

  private _updateStatusBar(): void {
    const el = this._statusBarEl;
    if (!el) return;
    const doc = el.ownerDocument;
    if (!doc) return;
    const tasks = this.getActiveBackgroundTasks();
    const alerts = this._recentDaemonNotices.filter(
      (n) => n.level === "error" || n.level === "warning"
    );

    el.classList.add("pf-is-inline-flex");
    const dot =
      el.querySelector<HTMLElement>(".pf-sb-dot") ?? doc.createElement("span");
    dot.className = `pf-sb-dot${
      tasks.length > 0 ? " is-busy" : alerts.length > 0 ? " is-warn" : ""
    }`;
    const label =
      el.querySelector<HTMLElement>(".pf-sb-label") ??
      doc.createElement("span");
    label.className = "pf-sb-label";

    if (tasks.length > 0) {
      if (!this._statusBarHeartbeat) {
        this._statusBarHeartbeat = setInterval(() => {
          if (this._unloaded || this.getActiveBackgroundTasks().length === 0) {
            if (this._statusBarHeartbeat) {
              clearInterval(this._statusBarHeartbeat);
              this._statusBarHeartbeat = null;
            }
          }
          this._updateStatusBar();
        }, 1000);
      }
      const primary = tasks[0];
      const prog =
        typeof primary.total === "number" && primary.total > 0
          ? ` (${primary.current ?? 0}/${primary.total})`
          : "";
      const elapsed =
        typeof primary.startedAt === "number" && primary.startedAt > 0
          ? ` · ${formatElapsedDuration(primary.startedAt)}`
          : "";
      label.textContent = `PaperForge · ${primary.phase || primary.label}${prog}${elapsed}`;
    } else {
      if (this._statusBarHeartbeat) {
        clearInterval(this._statusBarHeartbeat);
        this._statusBarHeartbeat = null;
      }
      if (alerts.length > 0) {
        label.textContent = `PaperForge · ${alerts.length}`;
      } else {
        const cnt = this._baseSnapshotCache?.rows
          ? Object.keys(this._baseSnapshotCache.rows).length
          : null;
        label.textContent = cnt !== null ? `PaperForge · ${cnt}` : "PaperForge";
      }
    }

    if (!dot.parentElement) el.appendChild(dot);
    if (!label.parentElement) el.appendChild(label);
    if (this._agentStatusBarEl && !this._agentStatusBarEl.parentElement) {
      el.appendChild(this._agentStatusBarEl);
    }
    this._updateAgentStatusBar();
    this._refreshStatusPopoverIfOpen(false, true);
    this._syncFloatingOrb(tasks, alerts);
  }

  private _isOrbSidebarLeaf(leaf: WorkspaceLeaf | null | undefined): boolean {
    if (!leaf) return false;
    const ws = this.app?.workspace as unknown as
      | { leftSplit?: unknown; rightSplit?: unknown }
      | undefined;
    const root = (leaf as unknown as { getRoot?: () => unknown }).getRoot?.();
    if (root && (root === ws?.leftSplit || root === ws?.rightSplit)) {
      return true;
    }
    const vt = String(leaf.view?.getViewType?.() ?? "").toLowerCase();
    return (
      vt === VIEW_TYPE_PAPERFORGE.toLowerCase() ||
      /^(file-explorer|search|bookmarks|tag|outline|backlink|outgoing-link|all-properties|file-properties)$/.test(
        vt
      )
    );
  }

  private _isOrbLeafVisibleInPane(
    leaf: WorkspaceLeaf | null | undefined
  ): boolean {
    if (!leaf || !leaf.view) return false;
    const anyLeaf = leaf as unknown as {
      parent?: { children?: unknown[]; currentTab?: number } | null;
      containerEl?: HTMLElement;
    };
    if (anyLeaf.parent === null) return false;
    if (anyLeaf.containerEl && anyLeaf.containerEl.isConnected === false) {
      return false;
    }
    const parent = anyLeaf.parent;
    if (
      parent &&
      Array.isArray(parent.children) &&
      typeof parent.currentTab === "number"
    ) {
      return parent.children[parent.currentTab] === leaf;
    }
    return true;
  }

  private _resolveOrbPanelLeaf(
    preferredLeaf?: WorkspaceLeaf | null
  ): WorkspaceLeaf | null {
    const ws = this.app?.workspace as unknown as
      | {
          activeLeaf?: WorkspaceLeaf | null;
          rootSplit?: unknown;
          getMostRecentLeaf?: (root?: unknown) => WorkspaceLeaf | null;
          iterateRootLeaves?: (cb: (leaf: WorkspaceLeaf) => void) => void;
          getActiveViewOfType?: (t: unknown) => { leaf?: WorkspaceLeaf } | null;
        }
      | undefined;
    if (!ws) return null;

    const isUsable = (
      leaf: WorkspaceLeaf | null | undefined
    ): leaf is WorkspaceLeaf =>
      Boolean(leaf) &&
      !this._isOrbSidebarLeaf(leaf) &&
      this._isOrbLeafVisibleInPane(leaf);

    if (isUsable(preferredLeaf)) {
      this._lastOrbPanelLeaf = preferredLeaf;
      return preferredLeaf;
    }

    if (isUsable(ws.activeLeaf)) {
      this._lastOrbPanelLeaf = ws.activeLeaf;
      return ws.activeLeaf;
    }

    const rootRecent = ws.rootSplit
      ? ws.getMostRecentLeaf?.(ws.rootSplit)
      : ws.getMostRecentLeaf?.();
    if (isUsable(rootRecent)) {
      this._lastOrbPanelLeaf = rootRecent;
      return rootRecent;
    }

    if (isUsable(this._lastOrbPanelLeaf)) {
      return this._lastOrbPanelLeaf;
    }

    let visibleRootLeaf: WorkspaceLeaf | null = null;
    if (typeof ws.iterateRootLeaves === "function") {
      ws.iterateRootLeaves((leaf) => {
        if (!visibleRootLeaf && isUsable(leaf)) {
          visibleRootLeaf = leaf;
        }
      });
    }
    if (visibleRootLeaf) {
      this._lastOrbPanelLeaf = visibleRootLeaf;
      return visibleRootLeaf;
    }

    const activePdf = ws.getActiveViewOfType?.(PaperForgePdfView as any);
    if (activePdf?.leaf) return activePdf.leaf;
    return ws.activeLeaf ?? ws.getMostRecentLeaf?.() ?? null;
  }

  private _getActivePanelPdfView(
    preferredLeaf?: WorkspaceLeaf | null
  ): PaperForgePdfView | null {
    const panelLeaf = this._resolveOrbPanelLeaf(preferredLeaf);
    const panelView = panelLeaf?.view;
    if (
      panelView &&
      (panelView instanceof PaperForgePdfView ||
        String(panelView.getViewType?.() ?? "").toLowerCase() ===
          VIEW_TYPE_PAPERFORGE_PDF.toLowerCase())
    ) {
      return panelView as PaperForgePdfView;
    }
    if (!panelLeaf) {
      const ws = this.app?.workspace as
        | { getActiveViewOfType?: (t: unknown) => PaperForgePdfView | null }
        | undefined;
      return ws?.getActiveViewOfType?.(PaperForgePdfView as any) ?? null;
    }
    return null;
  }

  private _isPdfViewActive(preferredLeaf?: WorkspaceLeaf | null): boolean {
    try {
      return Boolean(this._getActivePanelPdfView(preferredLeaf));
    } catch {
      return false;
    }
  }

  private _getOrbContextMode(
    preferredLeaf?: WorkspaceLeaf | null
  ): OrbContextMode {
    try {
      const panelLeaf = this._resolveOrbPanelLeaf(preferredLeaf);
      if (this._getActivePanelPdfView(panelLeaf)) {
        return "pdf";
      }
      const ws = this.app?.workspace as
        | {
            getActiveFile?: () => { path?: string; extension?: string } | null;
          }
        | undefined;
      const viewType = String(
        panelLeaf?.view?.getViewType?.() ?? ""
      ).toLowerCase();
      if (
        viewType === VIEW_TYPE_PF_BASE_TABLE.toLowerCase() ||
        viewType === "bases"
      ) {
        return "library";
      }
      const leafFile =
        (
          panelLeaf?.view as
            | { file?: { path?: string; extension?: string } | null }
            | undefined
        )?.file ?? null;
      const activeFile = panelLeaf ? leafFile : (ws?.getActiveFile?.() ?? null);
      const ext = String(activeFile?.extension ?? "").toLowerCase();
      const filePath = String(activeFile?.path ?? "");
      if (ext === "base" || filePath.toLowerCase().endsWith(".base")) {
        return "library";
      }
      if (filePath && this._resolvePaperByPath(filePath)) {
        return "paper_note";
      }
      if (filePath && ext === "md") {
        const af = this.app.vault.getAbstractFileByPath?.(
          filePath
        ) as TFile | null;
        const fm = af
          ? (this.app.metadataCache?.getFileCache?.(af)?.frontmatter as
              | Record<string, unknown>
              | undefined)
          : undefined;
        const fmKey = String(
          fm?.zotero_key ?? fm?.paperforge_key ?? fm?.pf_key ?? ""
        ).trim();
        if (fmKey) return "paper_note";
      }
    } catch {
      // Safe fallback
    }
    return "writing";
  }

  private _buildOrbToolboxBridge(): OrbToolboxBridge {
    const getPdfView = (): PaperForgePdfView | null =>
      this._getActivePanelPdfView();
    const copyText = async (text: string): Promise<boolean> => {
      try {
        if (
          typeof navigator !== "undefined" &&
          typeof navigator.clipboard?.writeText === "function"
        ) {
          await navigator.clipboard.writeText(text);
          pfNotify(
            this,
            getActiveLang() === "zh" ? "已复制到剪贴板" : "Copied to clipboard",
            2200
          );
          return true;
        }
      } catch {
        // Fallback below
      }
      return false;
    };
    return {
      syncZotero: () => this.triggerManualSync(),
      backfillEmbeddings: () => this.resumeEmbedBuild(),
      openLiteratureBase: (opts?: { filter?: string }) =>
        this.openLiteratureBase(opts),
      openHealthCheck: () => this.openOcrDiagnostic(),
      openSettings: () => this.openSettingsControlCenter(),
      getReaderAppearance: () => {
        const pv = getPdfView();
        if (!pv) return null;
        const rec = pv.getReconstructState?.();
        return {
          theme: pv.getReadingTheme(),
          fitWidth: pv.getFitWidth(),
          scale: pv.getScale(),
          setTheme: (theme) => pv.setReadingTheme(theme),
          setFitWidth: () => pv.setFitWidth(true),
          resetZoom: () => pv.resetZoom(),
          openCompanionNote: () => pv.openCompanionNote(),
          ...(rec
            ? {
                surfaceMode: rec.surfaceMode,
                setSurfaceMode: rec.setSurfaceMode,
                reconstructLayout: rec.layout,
                setReconstructLayout: rec.setLayout,
                reconstructLangMode: rec.langMode,
                setReconstructLangMode: rec.setLangMode,
                reconstructHasTranslation: rec.hasTranslation,
              }
            : {}),
        };
      },
      getActivePaper: () => {
        const pv = getPdfView();
        const rows = this._baseSnapshotCache?.rows ?? {};
        if (pv) {
          const info = pv.getPaperInfo();
          const row = info.key ? rows[info.key] : undefined;
          return {
            key: info.key,
            title: info.title || row?.title,
            citekey: row?.citation_key || undefined,
            notePath: info.notePath || row?.main_note_path || undefined,
            pdfAvailable: true,
          };
        }
        const ctx = this._resolveActivePaperKey();
        if (!ctx?.key) return null;
        const row = rows[ctx.key];
        return {
          key: ctx.key,
          title: row?.title,
          citekey: row?.citation_key || undefined,
          notePath: ctx.notePath || row?.main_note_path || undefined,
          pdfAvailable: Boolean(row?.has_pdf),
        };
      },
      copyText,
      openCompanionNote: (paper) => {
        const pv = getPdfView();
        if (pv) {
          void pv.openCompanionNote();
          return;
        }
        void openVaultFileSafely(this.app, {
          filePath: paper.notePath,
          zoteroKey: paper.key,
          mod: "split",
        });
      },
      openPaperPdf: (paper) => this.openPaperPdf(paper.key),
      runPaperIndexOrOcr: (paper) => {
        if (!paper.key) return;
        const row = this._baseSnapshotCache?.rows?.[paper.key];
        if (row?.ocr_status === "done") {
          void this.requestIndexRun({ kind: "papers", keys: [paper.key] });
        } else {
          void this.requestOcrRun({ kind: "papers", keys: [paper.key] });
        }
      },
      searchCitations: async (query: string): Promise<OrbCitationItem[]> => {
        if (!this._baseSnapshotCache?.rows) {
          await this.refreshBaseSnapshot().catch(() => null);
        }
        const rows = Object.values(this._baseSnapshotCache?.rows ?? {});
        const scored = rows
          .map((row) => ({
            row,
            score: scorePaperQuickMatch(row, query),
          }))
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, 8);
        return scored.map(({ row }) => ({
          key: row.zotero_key,
          title: row.title || row.zotero_key,
          firstAuthor: row.first_author || undefined,
          year: row.year || undefined,
          citekey: row.citation_key || undefined,
          notePath: row.main_note_path || undefined,
        }));
      },
      insertCitation: async (
        item: OrbCitationItem,
        format: "wikilink" | "citekey"
      ): Promise<boolean> => {
        const row = this._baseSnapshotCache?.rows?.[item.key] ?? {
          zotero_key: item.key,
          title: item.title,
          citation_key: item.citekey,
          main_note_path: item.notePath,
        };
        const text =
          format === "wikilink"
            ? formatPaperCitation(row as any)
            : formatCitationToken(row as any);
        try {
          const mdView = this.app.workspace.getActiveViewOfType?.(
            MarkdownView
          ) as MarkdownView | null;
          if (
            mdView?.editor &&
            typeof mdView.editor.replaceSelection === "function"
          ) {
            mdView.editor.replaceSelection(text);
            return true;
          }
        } catch {
          // Fall back to clipboard
        }
        return copyText(text);
      },
    };
  }

  private _syncFloatingOrb(
    tasks?: ActiveBackgroundTask[],
    alerts?: Array<{ level: string }>,
    preferredLeaf?: WorkspaceLeaf | null
  ): void {
    if (!this._floatingOrb || !this._floatingOrb.getElement()?.isConnected) {
      this._mountFloatingOrb();
    }
    if (!this._floatingOrb) return;
    const activeTasks =
      tasks ?? (this._daemonJobs ? this.getActiveBackgroundTasks() : []);
    const notices =
      alerts ??
      (this._recentDaemonNotices ?? []).filter(
        (n) => n.level === "error" || n.level === "warning"
      );
    const paperCount = this._baseSnapshotCache?.rows
      ? Object.keys(this._baseSnapshotCache.rows).length
      : null;
    const contextMode = this._getOrbContextMode(preferredLeaf);
    this._floatingOrb.update({
      tasks: activeTasks,
      paperCount,
      hasAttention: notices.some((n) => n.level === "warning"),
      hasError: notices.some((n) => n.level === "error"),
      isPdfViewActive: contextMode === "pdf",
      contextMode,
    });
  }

  private _pushMorphSearchScope(): void {
    const keymap = this.app?.keymap;
    if (!keymap) return;
    if (!this._morphSearchScope) {
      const scope = new Scope(this.app.scope);
      const claim = (ev: KeyboardEvent): boolean =>
        this._floatingOrb?.handleMorphKey(ev) ? false : true;
      scope.register(["Mod"], "Enter", claim);
      scope.register(["Ctrl"], "Enter", claim);
      scope.register(["Alt"], "Enter", claim);
      scope.register(["Shift"], "Enter", claim);
      scope.register([], "Enter", claim);
      scope.register([], "ArrowDown", claim);
      scope.register([], "ArrowUp", claim);
      scope.register([], "Escape", claim);
      this._morphSearchScope = scope;
    }
    if (this._morphSearchScopeActive) return;
    keymap.pushScope(this._morphSearchScope);
    this._morphSearchScopeActive = true;
  }

  private _popMorphSearchScope(): void {
    if (!this._morphSearchScopeActive || !this._morphSearchScope) {
      this._morphSearchScopeActive = false;
      return;
    }
    this.app?.keymap?.popScope(this._morphSearchScope);
    this._morphSearchScopeActive = false;
  }

  setActiveOrgFolderId(id: string | null): void {
    this._activeBaseOrgFolderId =
      typeof id === "string" && id.trim() ? id.trim() : null;
  }

  getActiveOrgFolderId(): string | null {
    return this._activeBaseOrgFolderId;
  }

  getCachedOrgFolders(): OrgFolderDto[] {
    return this._cachedOrgFolders;
  }

  async refreshOrgFoldersCache(): Promise<OrgFolderDto[]> {
    try {
      const tree = await this.getClient()?.orgTree?.();
      if (tree?.folders) {
        this._cachedOrgFolders = tree.folders;
      }
    } catch {
      // Keep last cached folder list
    }
    return this._cachedOrgFolders;
  }

  /** Append a Zotero collection (resolved to its immutable Zotero key) to the vault's sync scope, merging with existing backend scope and rolling back on failure. */
  async addZoteroCollectionToSyncScope(collectionPath: string): Promise<void> {
    const clean = String(collectionPath ?? "").trim();
    if (!clean) return;
    const isZh = getActiveLang() === "zh";
    const client = this.getClient();
    if (!client) return;

    // 1. Resolve display path / name to immutable Zotero collection key.
    let resolvedKey = clean;
    try {
      const zoteroDir =
        (this.settings.zotero_data_dir || "").trim() || undefined;
      let collections: Array<{
        key?: string;
        name?: string;
        path?: string;
      }> | null = null;
      if (typeof client.nativeZoteroCollections === "function") {
        const res = await client
          .nativeZoteroCollections(zoteroDir)
          .catch(() => null);
        if (res && Array.isArray(res.collections)) {
          collections = res.collections;
        }
      }
      if (!collections && typeof client.zoteroDetect === "function") {
        const res = await client.zoteroDetect(zoteroDir).catch(() => null);
        if (res && Array.isArray(res.collections)) {
          collections = res.collections;
        }
      }
      if (collections && collections.length > 0) {
        const lower = clean.toLowerCase();
        const match =
          collections.find((c) => String(c.key ?? "").trim() === clean) ??
          collections.find(
            (c) =>
              String(c.path ?? "")
                .trim()
                .toLowerCase() === lower
          ) ??
          collections.find(
            (c) =>
              String(c.name ?? "")
                .trim()
                .toLowerCase() === lower
          );
        if (match?.key && String(match.key).trim()) {
          resolvedKey = String(match.key).trim();
        } else if (!/^[A-Z0-9]{8}$/i.test(clean)) {
          pfNotify(
            this,
            isZh
              ? `未能解析 Zotero 集合「${clean}」的 Key，未修改同步范围`
              : `Could not resolve Zotero key for "${clean}" — sync scope unchanged`,
            6000
          );
          return;
        }
      }
    } catch {
      // If lookup threw, fall through when clean is already a valid key
    }

    // 2. Read existing backend `zotero_selected_collections` so we merge instead of overwriting.
    const prevLocalCols = Array.isArray(
      this.settings.zotero_selected_collections
    )
      ? [...this.settings.zotero_selected_collections]
      : undefined;
    let backendCols: string[] | null = null;
    if (typeof client.configList === "function") {
      try {
        const list = await client.configList();
        const rawVal = list?.fields?.find(
          (f) => f.key === "zotero_selected_collections"
        )?.value;
        if (rawVal != null) {
          const parsed = parseZoteroScopeStoredValue(rawVal);
          if (parsed) backendCols = parsed;
        }
      } catch {
        // Fall back to snapshot / local below
      }
    }
    if (
      !backendCols &&
      Array.isArray(this._baseSnapshotCache?.selected_zotero_collections)
    ) {
      backendCols = this._baseSnapshotCache.selected_zotero_collections
        .map((c) => String(c ?? "").trim())
        .filter(Boolean);
    }
    const baseCols = (
      backendCols ??
      (Array.isArray(this.settings.zotero_selected_collections)
        ? this.settings.zotero_selected_collections
        : [])
    )
      .map((c) => String(c ?? "").trim())
      .filter(Boolean);

    const alreadyAll = baseCols.includes("*");
    const alreadyIncluded =
      alreadyAll ||
      baseCols.some((c) => c.toLowerCase() === resolvedKey.toLowerCase());
    const nextCols = alreadyIncluded ? baseCols : [...baseCols, resolvedKey];

    let configUpdated = false;
    try {
      if (!alreadyIncluded && typeof client.configSet === "function") {
        await client.configSet(
          "zotero_selected_collections",
          JSON.stringify(nextCols)
        );
        configUpdated = true;
      }
      if (!alreadyIncluded) {
        this.settings.zotero_selected_collections = nextCols;
        await this.saveSettings().catch(() => undefined);
      }
      if (typeof client.sync === "function") {
        await client.sync();
      }
      await this.refreshBaseSnapshot().catch(() => undefined);
      this._emitStateChanged();
      pfNotify(
        this,
        isZh
          ? `已将「${clean}」加入同步范围并完成同步`
          : `Added "${clean}" to sync scope and synced`,
        4000
      );
    } catch (err) {
      if (!alreadyIncluded) {
        this.settings.zotero_selected_collections = prevLocalCols;
        await this.saveSettings().catch(() => undefined);
        if (configUpdated && typeof client.configSet === "function") {
          await client
            .configSet("zotero_selected_collections", JSON.stringify(baseCols))
            .catch(() => undefined);
        }
      }
      pfNotify(
        this,
        isZh
          ? `加入同步范围失败：${formatHumanError(err)}`
          : `Failed to add collection to sync scope: ${formatHumanError(err)}`,
        6000
      );
    }
  }

  private _mountFloatingOrb(): void {
    if (typeof document === "undefined" || !document.body) return;
    if (this._floatingOrb) {
      if (this._floatingOrb.getElement()?.isConnected) return;
      this._floatingOrb.destroy();
      this._floatingOrb = null;
    }
    const container = document.body;
    const readStr = (key: string): string => {
      const raw = (this.settings as unknown as Record<string, unknown>)?.[key];
      return typeof raw === "string" ? raw.trim() : "";
    };
    const orbOptions: FloatingOrbOptions & {
      getOrgFolders?: () => OrgFolderDto[];
      getOrgTree?: () => Promise<OrgTreeDto | null>;
      getActiveOrgFolderId?: () => string | null;
      getInboxCollectionName?: () => string;
    } = {
      container,
      layerStack: this.layerStack,
      isZh: () => getActiveLang() === "zh",
      getClient: () => this.getClient(),
      getPaperCount: () =>
        this._baseSnapshotCache?.rows
          ? Object.keys(this._baseSnapshotCache.rows).length
          : null,
      getTasks: () => (this._daemonJobs ? this.getActiveBackgroundTasks() : []),
      hasAttention: () =>
        (this._recentDaemonNotices ?? []).some((n) => n.level === "warning"),
      hasError: () =>
        (this._recentDaemonNotices ?? []).some((n) => n.level === "error"),
      isPdfViewActive: () => this._isPdfViewActive(),
      getContextMode: () => this._getOrbContextMode(),
      getToolboxBridge: () => this._buildOrbToolboxBridge(),
      getActivityProps: () =>
        this._buildActivityPopoverProps({ compact: true }),
      onQueuePopoverOpen: () => {
        this._refreshLocalActivity();
      },
      getDefaultCollection: () => readStr("fetch_default_collection"),
      getInboxCollectionName: () =>
        this._baseSnapshotCache?.inbox_state?.zotero_name?.trim() ||
        this._baseSnapshotCache?.inbox_collection?.trim() ||
        readStr("fetch_default_collection") ||
        "pf-inbox",
      getOrgFolders: () => this._cachedOrgFolders,
      getOrgTree: async (): Promise<OrgTreeDto | null> => {
        const tree = await this.getClient()?.orgTree?.();
        if (tree?.folders) this._cachedOrgFolders = tree.folders;
        return tree ?? null;
      },
      getActiveOrgFolderId: () => this._activeBaseOrgFolderId,
      getZoteroDataDir: () => readStr("zotero_data_dir"),
      onMorphSearchActiveChange: (active) => {
        if (active) this._pushMorphSearchScope();
        else this._popMorphSearchScope();
      },
      getSearchItems: () => {
        const snap = this._baseSnapshotCache ?? null;
        const seq = Number(snap?.seq ?? -1);
        if (
          this._searchItemsMemo.snap === snap &&
          this._searchItemsMemo.seq === seq
        ) {
          return this._searchItemsMemo.items;
        }
        const items = Object.values(snap?.rows ?? {}).map((row) => ({
          key: row.zotero_key,
          title: row.title || row.zotero_key,
          firstAuthor: row.first_author || undefined,
          year: row.year || undefined,
          journal: row.journal || undefined,
          citekey: row.citation_key || undefined,
          notePath: row.main_note_path || undefined,
          hasPdf: Boolean(row.has_pdf),
          badge: row.year || undefined,
        }));
        this._searchItemsMemo = { snap, seq, items };
        return items;
      },
      onOpenPaper: (docId, opts) => {
        const row = this._baseSnapshotCache?.rows?.[docId];
        const pageOpts =
          typeof opts?.page === "number" && opts.page > 0
            ? { page: opts.page }
            : undefined;
        const target = opts?.target ?? (pageOpts ? "split" : "note");
        if (target === "pdf") {
          void this.openPaperPdf(docId, pageOpts);
        } else if (target === "split") {
          void this.openPaperSplitReading(
            docId,
            row?.main_note_path || undefined,
            pageOpts
          );
        } else {
          void openVaultFileSafely(this.app, {
            filePath: row?.main_note_path || null,
            zoteroKey: docId,
            mod: false,
          });
        }
      },
      getTranslationBridge: () =>
        this._getActivePanelPdfView()?.getTranslationSnapshot?.() ?? null,
      onSyncNow: () => {
        this.triggerManualSync();
      },
      onPauseAll: () => {
        void this.pauseAllBackgroundTasks();
      },
      onPauseOcr: (jid) => {
        this._cancelOcrBackgroundTask({
          kind: "ocr",
          label: t("activity_ocr") || "Parsing fulltext",
          jobId: jid || undefined,
        }).catch((e) => {
          console.warn("PaperForge OCR cancel failed:", e);
          pfNotify(this, t("activity_pause_failed"));
        });
      },
      onCancelTask: (task) => {
        this._cancelBackgroundTask(task).catch((e) => {
          console.warn("PaperForge task cancel failed:", e);
          pfNotify(this, t("activity_pause_failed"));
        });
      },
      onResumeEmbed: () => {
        void this.resumeEmbedBuild();
      },
      onRepairOcr: () => {
        void this.triggerLocalOcrRepair();
      },
      onOpenCompanion: () => {
        void PaperForgeStatusView.open(this as any);
      },
      onOpenHub: () => {
        void this.openLiteratureBase();
      },
      onOpenSettings: (moduleId) => {
        if (moduleId) {
          this.openModuleSettings(moduleId);
        } else {
          this.openSettingsControlCenter();
        }
      },
      onOpenChrome: (url?: string) => {
        const clean = typeof url === "string" ? url.trim() : "";
        if (/^https?:\/\//i.test(clean)) {
          try {
            const el = (
              window as unknown as {
                require?: (m: string) => {
                  shell?: { openExternal?: (u: string) => void };
                };
              }
            ).require?.("electron");
            if (typeof el?.shell?.openExternal === "function") {
              el.shell.openExternal(clean);
              return;
            }
          } catch {
            // fallback below
          }
          window.open(clean, "_blank", "noopener,noreferrer");
          return;
        }
        const cli = this.getClient();
        if (cli && typeof cli.nativeFetchLogin === "function") {
          void cli.nativeFetchLogin("webvpn").then((res) => {
            if (res?.launched !== true) {
              pfNotify(
                this,
                this.settings.language === "en"
                  ? res?.error ||
                      "Could not launch Chrome — check Fetch settings"
                  : "未能启动 Chrome，请前往「设置 → 抓取」检查配置"
              );
            }
          });
        } else {
          this.openModuleSettings("fetch");
        }
      },
      onFetchComplete: () => {
        void this.refreshBaseSnapshot().catch(() => undefined);
      },
      onFetchBatchComplete: async (result) => {
        const client = this.getClient();
        const targetFolderId =
          typeof result?.orgFolderId === "string" && result.orgFolderId.trim()
            ? result.orgFolderId.trim()
            : null;
        if (!this._baseSnapshotCache) {
          await this.refreshBaseSnapshot().catch(() => undefined);
        }
        const hadBeforeSnap = this._baseSnapshotCache !== null;
        const beforeKeys = new Set(
          Object.keys(this._baseSnapshotCache?.rows ?? {})
        );
        if (client && result?.needsSync !== false) {
          try {
            if (typeof client.sync === "function") {
              await client.sync();
            }
          } catch {
            // Continue so assignment & snapshot refresh still settle cleanly
          }
        }
        await this.refreshBaseSnapshot().catch(() => undefined);
        const afterRows = this._baseSnapshotCache?.rows ?? {};
        const addKeySet = new Set<string>();
        for (const raw of result?.resolvedKeys ?? []) {
          const k = String(raw ?? "").trim();
          if (
            k &&
            !/^item-[0-9a-f-]{8,}$/i.test(k) &&
            (/^[A-Z0-9]{8}$/.test(k) || Boolean(afterRows[k]))
          ) {
            addKeySet.add(k);
          }
        }
        if (hadBeforeSnap) {
          for (const k of Object.keys(afterRows)) {
            if (!beforeKeys.has(k)) addKeySet.add(k);
          }
        }
        const normDoi = (v: string) =>
          v
            .trim()
            .replace(/^https?:\/\/(?:dx\.)?doi\.org\/|^doi:\s*/i, "")
            .toLowerCase();
        const normPmid = (v: string) =>
          v
            .trim()
            .replace(
              /^https?:\/\/(?:www\.)?(?:pubmed\.)?ncbi\.nlm\.nih\.gov\/(?:pubmed\/)?|^pmid:\s*/i,
              ""
            )
            .replace(/\/+$/, "");
        const normTitle = (v: string) =>
          v.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
        const qDois = new Map<string, string>();
        const qPmids = new Map<string, string>();
        const qTitles = new Map<string, string>();
        const resolvedKeyByQuery: Record<string, string> = {};
        for (const q of result?.queries ?? []) {
          const s = String(q ?? "").trim();
          if (!s) continue;
          const d = normDoi(s);
          if (d.startsWith("10.") && d.includes("/")) qDois.set(d, s);
          const p = normPmid(s);
          if (/^\d{4,12}$/.test(p)) qPmids.set(p, s);
          const nt = normTitle(s);
          if (nt.length >= 8) qTitles.set(nt, s);
        }
        if (qDois.size || qPmids.size || qTitles.size) {
          for (const [k, row] of Object.entries(afterRows)) {
            const rd = row.doi ? normDoi(row.doi) : "";
            const rp = row.pmid ? normPmid(row.pmid) : "";
            const rt = row.title ? normTitle(row.title) : "";
            const matchedQuery =
              (rd && qDois.get(rd)) ||
              (rp && qPmids.get(rp)) ||
              (rt && qTitles.get(rt)) ||
              "";
            if (matchedQuery) {
              addKeySet.add(k);
              resolvedKeyByQuery[matchedQuery] = k;
            }
          }
        }
        const addKeys = Array.from(addKeySet);
        if (
          Array.isArray(result?.queries) &&
          result.queries.length === 1 &&
          addKeys.length === 1 &&
          !resolvedKeyByQuery[result.queries[0]]
        ) {
          resolvedKeyByQuery[result.queries[0]] = addKeys[0];
        }
        let assignedFolderId: string | null = null;
        if (
          client &&
          targetFolderId &&
          addKeys.length > 0 &&
          typeof client.orgAssign === "function"
        ) {
          try {
            const assigned = await client.orgAssign({
              folder_id: targetFolderId,
              add_keys: addKeys,
            });
            if (!assigned) {
              console.warn("PaperForge fetch orgAssign returned null", {
                targetFolderId,
                addKeys,
              });
              pfNotify(
                this,
                this.settings.language === "en"
                  ? "Papers synced, but project assignment failed"
                  : "文献已同步，但归入项目失败"
              );
            } else {
              assignedFolderId = targetFolderId;
              await this.refreshBaseSnapshot().catch(() => undefined);
            }
          } catch (err) {
            logBackgroundError(this, "fetch.orgAssign", err);
            pfNotify(
              this,
              this.settings.language === "en"
                ? "Papers synced, but project assignment failed"
                : "文献已同步，但归入项目失败"
            );
          }
        }
        void this.refreshOrgFoldersCache().catch(() => undefined);
        this._emitStateChanged(addKeys);
        return {
          resolvedKeys: addKeys,
          resolvedKeyByQuery,
          assignedFolderId,
        };
      },
      onSaveDefaultCollection: (col) => {
        (this.settings as unknown as Record<string, unknown>)[
          "fetch_default_collection"
        ] = col;
        void this.saveSettings().catch(() => undefined);
        void this.getClient()
          ?.configSet?.("fetch_default_collection", col)
          .catch(() => undefined);
      },
    };
    try {
      this._floatingOrb = new PaperForgeFloatingOrb(orbOptions);
      void this.refreshOrgFoldersCache().catch(() => undefined);
    } catch (err) {
      this._floatingOrb = null;
      logBackgroundError(this, "orb.mount", err);
      return;
    }
    const ws = this.app?.workspace as
      | {
          on?: (
            name: string,
            cb: (...args: unknown[]) => void
          ) => import("obsidian").EventRef;
        }
      | undefined;
    if (typeof ws?.on === "function") {
      const ref = ws.on("paperforge:pdf-state", () => {
        this._syncFloatingOrb();
      });
      if (ref) this.registerEvent(ref);
      const transRef = ws.on("paperforge:trans-state-changed", () => {
        this._syncFloatingOrb();
      });
      if (transRef) this.registerEvent(transRef);
      const leafRef = ws.on("active-leaf-change", (leaf?: unknown) => {
        this._syncFloatingOrb(
          undefined,
          undefined,
          (leaf as WorkspaceLeaf | null) ?? null
        );
      });
      if (leafRef) this.registerEvent(leafRef);
      const fileRef = ws.on("file-open", () => {
        this._syncFloatingOrb();
      });
      if (fileRef) this.registerEvent(fileRef);
      const layoutRef = ws.on("layout-change", () => {
        this._syncFloatingOrb();
      });
      if (layoutRef) this.registerEvent(layoutRef);
    }
    this._syncFloatingOrb();
  }

  private _setupEcosystemHooks(): void {
    if (
      typeof (this as { addStatusBarItem?: unknown }).addStatusBarItem ===
      "function"
    ) {
      this._statusBarEl = this.addStatusBarItem();
      this._statusBarEl.addClass?.("pf-status-bar-item");
      this._statusBarEl.setAttribute?.(
        "title",
        getActiveLang() === "zh"
          ? "PaperForge 后台活动中心（点击展开）"
          : "PaperForge Background Activity Center (click to open)"
      );
      this._statusBarEl.addEventListener("click", () => {
        this.toggleActivityCenter();
      });
      this._updateStatusBar();
    }
    this._mountFloatingOrb();

    if (
      typeof (this as { registerObsidianProtocolHandler?: unknown })
        .registerObsidianProtocolHandler === "function"
    ) {
      this.registerObsidianProtocolHandler("paperforge", (params) => {
        const {
          action: act,
          key,
          query,
          page,
          annId,
          issues,
        } = sanitizePaperForgeProtocolParams(params);
        const validActions: Record<string, true> = {
          "open-pdf": true,
          "open-split": true,
          "open-hub": true,
          "open-companion": true,
          search: true,
        };
        if (!act || validActions[act] !== true) {
          const msg = t("protocol_invalid_action").replace(
            "{action}",
            act || "(empty)"
          );
          logBackgroundError(
            this,
            "protocol.invalid-action",
            new Error(`unknown protocol action: ${act || "<empty>"}`)
          );
          pfNotify(this, msg, 5000);
          return;
        }
        if (issues.length > 0) {
          const detail = issues.join(", ");
          logBackgroundError(
            this,
            "protocol.invalid-params",
            new Error(`invalid protocol parameters: ${detail}`)
          );
          pfNotify(
            this,
            t("protocol_invalid_param").replace("{param}", detail),
            5000
          );
        }
        const pluginRef = this as unknown as Parameters<
          typeof PaperForgeStatusView.open
        >[0];
        const reportActionError = (scope: string, err: unknown) => {
          logBackgroundError(this, scope, err);
          pfNotify(
            this,
            t("protocol_internal_error").replace(
              "{detail}",
              err instanceof Error ? err.message : String(err ?? "unknown")
            ),
            6000
          );
        };
        if (act === "open-pdf") {
          if (!key) {
            logBackgroundError(
              this,
              "protocol.missing-key",
              new Error("open-pdf requires key")
            );
            pfNotify(this, t("protocol_missing_key"), 5000);
            return;
          }
          void (async () => {
            const resolvedKey = await this._resolveProtocolPaperKey(key);
            await this.openPaperPdf(resolvedKey, { page, annId });
          })().catch((err) => reportActionError("protocol.open-pdf", err));
        } else if (act === "open-split") {
          if (!key) {
            logBackgroundError(
              this,
              "protocol.missing-key",
              new Error("open-split requires key")
            );
            pfNotify(this, t("protocol_missing_key"), 5000);
            return;
          }
          void (async () => {
            const resolvedKey = await this._resolveProtocolPaperKey(key);
            await this.openPaperSplitReading(resolvedKey, undefined, {
              page,
              annId,
            });
          })().catch((err) => reportActionError("protocol.open-split", err));
        } else if (act === "open-hub") {
          void this.openLiteratureBase().catch((err) =>
            reportActionError("protocol.open-hub", err)
          );
        } else if (act === "open-companion") {
          void (async () => {
            const paperKey = key
              ? await this._resolveProtocolPaperKey(key)
              : undefined;
            await PaperForgeStatusView.open(
              pluginRef,
              paperKey ? { paperKey } : undefined
            );
          })().catch((err) =>
            reportActionError("protocol.open-companion", err)
          );
        } else if (act === "search") {
          void PaperForgeStatusView.open(
            pluginRef,
            query ? { query } : undefined
          ).catch((err) => reportActionError("protocol.search", err));
        }
      });
    }

    if (
      typeof (this as { registerEvent?: unknown }).registerEvent === "function"
    ) {
      const addPaperItems = (menu: unknown, file: unknown) => {
        if (
          !(file instanceof TFile) ||
          (file.extension !== "md" && file.extension !== "pdf")
        )
          return;
        const row = this._resolvePaperByPath(file.path);
        if (!row) return;
        const m = menu as {
          addSeparator?: () => void;
          addItem?: (cb: (item: any) => void) => void;
        };
        m.addSeparator?.();
        if (row.has_pdf) {
          m.addItem?.((item) => {
            item
              .setTitle(`PaperForge: ${t("ctx_open_pdf")}`)
              .setIcon("book-open")
              .onClick(() => void this.openPaperPdf(row.zotero_key));
          });
          m.addItem?.((item) => {
            item
              .setTitle(`PaperForge: ${t("ctx_split_reading")}`)
              .setIcon("columns-2")
              .onClick(
                () =>
                  void this.openPaperSplitReading(
                    row.zotero_key,
                    row.main_note_path
                  )
              );
          });
        }
        m.addItem?.((item) => {
          item
            .setTitle(`PaperForge: ${t("base_run_selected_ocr")}`)
            .setIcon("play")
            .onClick(
              () =>
                void this.requestOcrRun({
                  kind: "papers",
                  keys: [row.zotero_key],
                })
            );
        });
      };

      const wsAny = this.app.workspace as unknown as {
        on: (ev: string, cb: (...args: any[]) => void) => any;
      };
      if (typeof wsAny?.on === "function") {
        this.registerEvent(wsAny.on("file-menu", addPaperItems));
        this.registerEvent(
          wsAny.on("files-menu", (menu, files: unknown[]) => {
            if (!Array.isArray(files) || files.length === 0) return;
            const keys: string[] = [];
            for (const f of files) {
              if (
                !(f instanceof TFile) ||
                (f.extension !== "md" && f.extension !== "pdf")
              )
                continue;
              const row = this._resolvePaperByPath(f.path);
              if (row?.has_pdf && row.zotero_key) keys.push(row.zotero_key);
            }
            if (keys.length === 0) return;
            const uniq = Array.from(new Set(keys));
            const m = menu as {
              addSeparator?: () => void;
              addItem?: (cb: (item: any) => void) => void;
            };
            m.addSeparator?.();
            m.addItem?.((item) => {
              item
                .setTitle(
                  `PaperForge: ${t("base_run_selected_ocr")} (${uniq.length})`
                )
                .setIcon("play")
                .onClick(
                  () =>
                    void this.requestOcrRun({
                      kind: "papers",
                      keys: uniq,
                    })
                );
            });
          })
        );
        this.registerEvent(
          wsAny.on("editor-menu", (menu, _editor, info) => {
            const file = (info as { file?: unknown } | undefined)?.file;
            addPaperItems(menu, file);
            // Insert Citation only makes sense in Markdown editors/files.
            if (!(file instanceof TFile) || file.extension !== "md") return;
            const m = menu as {
              addItem?: (cb: (item: any) => void) => void;
            };
            m.addItem?.((item) => {
              item
                .setTitle(
                  `PaperForge: ${t("cmd_insert_citation") || "Insert Citation"}`
                )
                .setIcon("quote-glyph")
                .onClick(() => {
                  new PaperForgeQuickSwitcherModal(
                    this.app,
                    this,
                    "cite"
                  ).open();
                });
            });
          })
        );
        this.registerEvent(
          wsAny.on("window-open", (_wsWin, win: Window) => {
            if (win?.document) {
              this._popoutWindows.add(win);
              this._applyThemeClassesToDoc(win.document);
              win.document.addEventListener(
                "keydown",
                this._onLayerStackKeyDown,
                true
              );
            }
          })
        );
        this.registerEvent(
          wsAny.on("window-close", (_wsWin, win: Window) => {
            if (win) {
              win.document?.removeEventListener(
                "keydown",
                this._onLayerStackKeyDown,
                true
              );
              this._popoutWindows.delete(win);
            }
          })
        );
      }
    }
  }

  async refreshBaseSnapshot(changedKeys: string[] = []) {
    if (this._snapshotRefreshInFlight) {
      if (!this._snapshotRefreshQueued) {
        this._snapshotRefreshQueued = true;
        this._snapshotRefreshQueuedKeys = [...changedKeys];
        this._snapshotRefreshQueuedPromise = new Promise((resolve) => {
          this._snapshotRefreshQueuedResolve = resolve;
        }) as unknown as PaperForgePlugin["_snapshotRefreshQueuedPromise"];
      } else {
        this._snapshotRefreshQueuedKeys = Array.from(
          new Set([...this._snapshotRefreshQueuedKeys, ...changedKeys])
        );
      }
      const queuedPromise = this._snapshotRefreshQueuedPromise;
      if (queuedPromise) return queuedPromise;
      return this._baseSnapshotCache ?? null;
    }
    const run = this._runRefreshBaseSnapshot(changedKeys);
    this._snapshotRefreshInFlight = run;
    try {
      return await run;
    } finally {
      if (this._snapshotRefreshInFlight === run)
        this._snapshotRefreshInFlight = null;
      if (this._snapshotRefreshQueued) {
        const queuedKeys = this._snapshotRefreshQueuedKeys;
        const resolveQueued = this._snapshotRefreshQueuedResolve;
        this._snapshotRefreshQueued = false;
        this._snapshotRefreshQueuedKeys = [];
        this._snapshotRefreshQueuedPromise = null;
        this._snapshotRefreshQueuedResolve = null;
        void this.refreshBaseSnapshot(queuedKeys).then(
          (value) => resolveQueued?.(value ?? null),
          () => resolveQueued?.(this._baseSnapshotCache ?? null)
        );
      }
    }
  }

  private async _runRefreshBaseSnapshot(
    changedKeys: string[] = []
  ): Promise<BaseTableSnapshotDto | null> {
    const readId = (this._baseReadId || 0) + 1;
    this._baseReadId = readId;
    try {
      const previous = this._baseSnapshotCache;
      const snap = await this.getClient().getBaseTableSnapshot();
      if (this._unloaded || readId < this._baseAppliedReadId)
        return this._baseSnapshotCache;
      const snapSeq =
        typeof snap?.seq === "number" &&
        Number.isFinite(snap.seq) &&
        snap.seq >= 0
          ? snap.seq
          : null;
      const pending = this._pendingStateSeq;
      if (snapSeq !== null && snapSeq < this._lastStateSeq) {
        // A lower seq is normally a stale cached response. Adopt it only when
        // the file signal itself observed a reset (pending low-water mark);
        // restored vaults / rebuilt indexes reset .state-seq.json to 0.
        const resetObserved = pending !== null && pending <= snapSeq;
        if (!resetObserved) {
          this._logBackgroundError(
            "state-seq.stale-snapshot",
            new Error(
              `snapshot seq ${snapSeq} is older than applied seq ${this._lastStateSeq}`
            )
          );
          if (pending !== null && pending !== this._lastStateSeq) {
            this._scheduleStateSeqRetry();
          }
          return this._baseSnapshotCache;
        }
      }
      let retainPending = false;
      this._baseAppliedReadId = readId;
      this._baseSnapshotCache = snap;
      this.lastBaseSnapshotError = null;
      if (snapSeq !== null) {
        this._lastStateSeq = snapSeq;
        if (pending !== null) {
          if (pending > snapSeq) retainPending = true;
          else this._pendingStateSeq = null;
        }
      } else if (pending !== null) {
        // Production snapshots always carry seq. If metadata is missing we
        // may apply the data, but cannot confirm an observed pending seq.
        this._logBackgroundError(
          "state-seq.missing-snapshot-seq",
          new Error("snapshot response is missing a valid seq")
        );
        retainPending = true;
      }
      if (this._pendingStateSeq === null) this._stateSeqRetryAttempt = 0;
      const diffKeys = this._diffSnapshotChangedKeys(previous, snap);
      const effectiveKeys = Array.from(
        new Set([...changedKeys, ...diffKeys].filter(Boolean))
      );
      this._emitStateChanged(
        effectiveKeys,
        previous == null || diffKeys.length > 0
      );
      if (retainPending) this._scheduleStateSeqRetry();
      return snap;
    } catch (err) {
      this.lastBaseSnapshotError =
        formatHumanError(err) ||
        (err instanceof Error ? err.message : String(err || "Snapshot error"));
      this._logBackgroundError("refreshBaseSnapshot", err);
      if (
        this._pendingStateSeq !== null &&
        this._pendingStateSeq !== this._lastStateSeq
      ) {
        this._scheduleStateSeqRetry();
      }
      return this._baseSnapshotCache ?? null;
    }
  }

  private _logBackgroundError(scope: string, err: unknown): void {
    logBackgroundError(this, scope, err);
  }

  getLastBackgroundError() {
    return this._lastBackgroundError ?? null;
  }

  private _refreshBaseSnapshotLogged(
    changedKeys: string[] = [],
    scope = "refreshBaseSnapshot"
  ) {
    return refreshBaseSnapshotLogged(this, changedKeys, scope);
  }

  private _readObservedStateRecord(seqFile: string): {
    seq: number;
    changedKeys: string[];
  } {
    const parsed = JSON.parse(fs.readFileSync(seqFile, "utf-8")) as {
      seq?: unknown;
      changed_keys?: unknown;
    };
    const seq = parsed?.seq;
    if (typeof seq !== "number" || !Number.isFinite(seq) || !(seq >= 0)) {
      throw new Error(`invalid state-seq: ${String(seq)}`);
    }
    const rawKeys = Array.isArray(parsed?.changed_keys)
      ? parsed.changed_keys
      : [];
    const changedKeys = rawKeys
      .filter((k): k is string => typeof k === "string" && k.trim().length > 0)
      .map((k) => k.trim())
      .slice(0, 50);
    return { seq, changedKeys };
  }

  private _readStateSeqHint(): {
    seq: number;
    changedKeys: string[];
  } | null {
    try {
      let seqFile = this._stateSeqFile;
      if (!seqFile) {
        const adapter: unknown = this.app?.vault?.adapter;
        const base =
          adapter &&
          typeof adapter === "object" &&
          "basePath" in adapter &&
          typeof adapter.basePath === "string"
            ? adapter.basePath
            : "";
        if (!base) return null;
        seqFile = path.join(
          resolveVaultPaths(base).indexesDir,
          ".state-seq.json"
        );
      }
      if (!seqFile || !fs.existsSync(seqFile)) return null;
      return this._readObservedStateRecord(seqFile);
    } catch {
      return null;
    }
  }

  private _diffSnapshotChangedKeys(
    previous: BaseTableSnapshotDto | null,
    next: BaseTableSnapshotDto | null
  ): string[] {
    if (!previous || !next) return [];
    const prevRows = previous.rows ?? {};
    const nextRows = next.rows ?? {};
    const changed: string[] = [];
    for (const key of Object.keys(nextRows)) {
      const nextRow = nextRows[key];
      const prevRow = prevRows[key];
      if (!prevRow || !this._sameSnapshotRow(prevRow, nextRow)) {
        changed.push(key);
      }
    }
    for (const key of Object.keys(prevRows)) {
      if (!(key in nextRows)) changed.push(key);
    }
    return changed;
  }

  private _sameSnapshotRow(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object")
      return false;
    const left = a as Record<string, unknown>;
    const right = b as Record<string, unknown>;
    const fields = [
      "zotero_key",
      "citation_key",
      "title",
      "first_author",
      "year",
      "journal",
      "impact_factor",
      "impact_factor_source",
      "journal_partition",
      "domain",
      "abstract",
      "doi",
      "pmid",
      "has_pdf",
      "pdf_file_missing",
      "do_ocr",
      "analyze",
      "ocr_status",
      "deep_reading_status",
      "index_status",
      "body_units_count",
      "valid_vector_count",
      "main_note_path",
      "pdf_path",
      "user_ann_count",
      "agent_ann_count",
      "memory_facet_count",
      "memory_updated_at",
      "needs_diagnostic",
      "zotero_out_of_scope",
      "inbox_collection",
    ];
    for (const field of fields) {
      if (left[field] !== right[field]) return false;
    }
    const arrayFields = [
      "collections",
      "projects",
      "org_folder_ids",
      "out_of_scope_collections",
    ];
    for (const field of arrayFields) {
      const la = Array.isArray(left[field]) ? (left[field] as unknown[]) : [];
      const ra = Array.isArray(right[field]) ? (right[field] as unknown[]) : [];
      if (la.length !== ra.length) return false;
      for (let i = 0; i < la.length; i += 1) {
        if (la[i] !== ra[i]) return false;
      }
    }
    return true;
  }

  private _scheduleStateSeqRetry(): void {
    if (this._unloaded || !this._stateSeqFile || this._stateSeqTimer) return;
    const delays = [100, 200, 400, 800, 1600];
    const attempt = this._stateSeqRetryAttempt || 0;
    if (attempt >= delays.length) return;
    const delay = delays[attempt];
    this._stateSeqRetryAttempt = attempt + 1;
    this._stateSeqTimer = setTimeout(() => {
      this._stateSeqTimer = null;
      this._attemptStateSeqRead(0);
    }, delay);
  }

  private _scheduleStateSeqDebounce(): void {
    if (this._unloaded || !this._stateSeqFile) return;
    if (this._stateSeqTimer) clearTimeout(this._stateSeqTimer);
    this._stateSeqRetryAttempt = 0;
    const isBatchBusy =
      this._ocrRunning ||
      this._autoSyncRunning ||
      (this._daemonJobs?.size ?? 0) > 0;
    const delayMs = isBatchBusy ? 600 : 150;
    this._stateSeqTimer = setTimeout(() => {
      this._stateSeqTimer = null;
      this._attemptStateSeqRead(0);
    }, delayMs);
  }

  private _attemptStateSeqRead(attempt: number): void {
    if (this._unloaded || !this._stateSeqFile) return;
    const seqFile = this._stateSeqFile;
    let seq: number;
    let observedChangedKeys: string[] = [];
    try {
      const observed = this._readObservedStateRecord(seqFile);
      seq = observed.seq;
      observedChangedKeys = observed.changedKeys;
    } catch (err) {
      this._logBackgroundError("state-seq.read", err);
      const delays = [100, 200, 400, 800, 1600];
      if (attempt >= delays.length) {
        // Preserve a previously observed pending seq; when no observation
        // exists, a reset to 0 is the legitimate "signal was removed/reset"
        // case. Fall back to the snapshot authority and let periodic
        // reconciliation retry later.
        this._logBackgroundError(
          "state-seq.read-exhausted",
          err instanceof Error ? err : new Error(String(err))
        );
        if (this._pendingStateSeq === null) this._pendingStateSeq = 0;
        this._stateSeqRetryAttempt = delays.length;
        try {
          this.getClient()?.invalidateCache?.();
        } catch (invalidateErr) {
          this._logBackgroundError("state-seq.invalidateCache", invalidateErr);
        }
        void this._refreshBaseSnapshotLogged([], "state-seq.read-exhausted");
        return;
      }
      if (this._stateSeqTimer) clearTimeout(this._stateSeqTimer);
      this._stateSeqTimer = setTimeout(() => {
        this._stateSeqTimer = null;
        this._attemptStateSeqRead(attempt + 1);
      }, delays[attempt]);
      return;
    }
    if (seq === this._lastStateSeq && this._pendingStateSeq === null) return;
    const pending = this._pendingStateSeq;
    this._pendingStateSeq = pending === null ? seq : Math.max(pending, seq);
    this._stateSeqRetryAttempt = 0;
    try {
      this.getClient()?.invalidateCache?.();
    } catch (err) {
      this._logBackgroundError("state-seq.invalidateCache", err);
    }
    void this._refreshBaseSnapshotLogged(
      observedChangedKeys,
      "state-seq.refresh"
    );
  }

  private _reconcileStateSeq(): void {
    this._attemptStateSeqRead(0);
  }

  private _ensureStateSeqReconciliation(): void {
    if (this._unloaded) return;
    if (!this._stateSeqReconcileTimer) {
      this._stateSeqReconcileTimer = setInterval(
        () => this._reconcileStateSeq(),
        15000
      );
      const timer = this._stateSeqReconcileTimer as unknown as {
        unref?: () => void;
      };
      timer?.unref?.();
    }
    if (this._stateSeqFocusHandler) return;
    const handler = () => this._reconcileStateSeq();
    const doc =
      this._statusBarEl?.ownerDocument ??
      (typeof document !== "undefined" ? document : null);
    const win =
      doc?.defaultView ?? (typeof window !== "undefined" ? window : null);
    if (win && typeof win.addEventListener === "function") {
      win.addEventListener("focus", handler);
      this._stateSeqFocusTarget = win;
      this._stateSeqFocusHandler = handler;
    } else if (doc && typeof this.registerDomEvent === "function") {
      (
        this as unknown as {
          registerDomEvent: (el: unknown, ev: string, cb: () => void) => void;
        }
      ).registerDomEvent(doc, "focus", handler);
      this._stateSeqFocusHandler = handler;
    }
  }

  private _stopStateSeqWatcher(): void {
    if (this._stateSeqTimer) {
      clearTimeout(this._stateSeqTimer);
      this._stateSeqTimer = null;
    }
    if (this._stateSeqReconcileTimer) {
      clearInterval(this._stateSeqReconcileTimer);
      this._stateSeqReconcileTimer = null;
    }
    if (this._stateSeqFocusTarget && this._stateSeqFocusHandler) {
      try {
        this._stateSeqFocusTarget.removeEventListener(
          "focus",
          this._stateSeqFocusHandler
        );
      } catch {
        // ignore focus listener removal errors
      }
    }
    this._stateSeqFocusTarget = null;
    this._stateSeqFocusHandler = null;
    try {
      this._stateSeqWatcher?.close?.();
    } catch {
      // ignore watcher close errors
    }
    this._stateSeqWatcher = null;
    this._stateSeqFile = null;
  }

  triggerManualSync(): void {
    if (this._settingTab?.hasUnappliedLibraryChanges) {
      pfNotify(this, t("library_apply_before_sync"));
      return;
    }
    if (this._autoSyncRunning) {
      pfNotify(this, t("activity_syncing") || "正在同步文献库，请稍候…", 3000);
      this._updateStatusBar();
      return;
    }
    const vaultPath = (
      this.app.vault.adapter as unknown as { basePath?: string }
    )?.basePath;
    if (vaultPath) {
      this._autoSync(vaultPath);
      this._updateStatusBar();
    }
  }

  openOcrDiagnostic(paperKey?: string): void {
    if (!paperKey) {
      void this.openLiteratureBase();
      return;
    }
    const client = this.getClient();
    new OcrPaperDiagnosticModal(this.app, {
      paperKey,
      getClient: () => client,
      onLocalRebuild: async (k) => {
        await this.requestOcrRebuildDerived(k);
      },
      onRerunOcr: async (k) => {
        await this.requestIndexRun({ kind: "papers", keys: [k], force: true });
      },
      onOpenNote: (k) => {
        void openVaultFileSafely(this.app, { zoteroKey: k });
      },
      onOpenVersions: (k) => {
        void this._openPaperVersionsModal(k);
      },
    }).open();
  }

  async requestOcrRebuildDerived(paperKey: string): Promise<void> {
    const client = this.getClient();
    if (client.isOperationActive("ocr")) {
      pfNotify(
        this,
        t("ocr_already_running") || "OCR operation already running"
      );
      return;
    }
    try {
      const result = await client.runAction({
        action_id: "ocr.rebuild_derived",
        scope: { kind: "papers", keys: [paperKey] },
        follow: "auto",
      });
      client.invalidateCache([`paper:${paperKey}`, "ocr", "library"]);
      if (result.ok) {
        pfNotify(this, t("action_ocr_rebuild_derived") || "Rebuilt OCR output");
      } else {
        const msg =
          (result.payload as { error?: { message?: string } } | undefined)
            ?.error?.message ?? `exit code ${result.exitCode}`;
        pfNotify(this, `${t("ocr_error_notice") || "OCR error"}: ${msg}`, 6000);
      }
      this._emitStateChanged();
    } catch (err: unknown) {
      pfNotify(this, err instanceof Error ? err.message : String(err), 6000);
    }
  }

  private async _openPaperVersionsModal(paperKey: string): Promise<void> {
    const client = this.getClient();
    try {
      const info = await client.versionsShow(paperKey);
      const modalOpts = {
        isRestored: info.restored_pinned,
        layerStack: this.layerStack,
        sidecarImpact: info.sidecar_impact,
      };
      if (info.versions.length > 0) {
        new VersionRestoreModal(
          this.app,
          paperKey,
          info.versions,
          info.current_label,
          info.current_path,
          (label) => client.versionsRestore(paperKey, label),
          () => this._emitStateChanged(),
          () => client.versionsResetLive(paperKey),
          undefined,
          modalOpts
        ).open();
        return;
      }
      const backups = await client.versionsBackups(paperKey);
      if (backups.length > 0) {
        new VersionRestoreModal(
          this.app,
          paperKey,
          backups,
          "",
          info.current_path,
          (label) => client.versionsRestore(paperKey, label),
          () => this._emitStateChanged(),
          () => client.versionsResetLive(paperKey),
          undefined,
          modalOpts
        ).open();
      } else {
        pfNotify(
          this,
          t("ocr_ws_restore_unavailable") || "No backup versions available"
        );
      }
    } catch (err: unknown) {
      pfNotify(this, formatHumanError(err), 4000);
    }
  }

  async openLiteratureBase(opts?: { filter?: string }): Promise<void> {
    const emitFocusFilter = () => {
      const f = opts?.filter?.trim();
      if (!f) return;
      const ws = this.app.workspace as unknown as {
        trigger?: (name: string, ...args: unknown[]) => void;
      };
      ws?.trigger?.("paperforge:base-focus-filter", { filter: f });
    };
    const vaultBase =
      (this.app.vault.adapter as unknown as { basePath?: string })?.basePath ??
      "";
    const pathCfg = vaultBase ? readPathConfig(vaultBase) : null;
    const cfgBase = pathCfg?.base_dir || "";
    const baseDir = (cfgBase || this.settings.base_dir || "Bases").replace(
      /[\\/]+$/,
      ""
    );
    const preferredPath = baseDir ? `${baseDir}/PaperForge Hub.base` : "";
    const legacyPath = baseDir ? `${baseDir}/Literature Hub.base` : "";
    const openResolvedFile = async (file: TFile): Promise<boolean> => {
      if (typeof this.app.workspace?.getLeaf === "function") {
        const leaf = this.app.workspace.getLeaf(false);
        if (typeof leaf?.openFile === "function") {
          await leaf.openFile(file);
          this._syncFloatingOrb(undefined, undefined, leaf);
          emitFocusFilter();
          return true;
        }
      }
      await this.app.workspace.openLinkText(file.path, "");
      emitFocusFilter();
      return true;
    };
    const vaultFiles = this.app.vault.getFiles?.();
    const targetFile =
      (preferredPath &&
        this.app.vault.getAbstractFileByPath?.(preferredPath)) ||
      vaultFiles?.find((f) => f.name === "PaperForge Hub.base") ||
      (legacyPath && this.app.vault.getAbstractFileByPath?.(legacyPath)) ||
      vaultFiles?.find((f) => f.name === "Literature Hub.base") ||
      null;
    if (targetFile) {
      if ("extension" in targetFile) {
        await openResolvedFile(targetFile as TFile);
        return;
      }
      await this.app.workspace.openLinkText(targetFile.path, "");
      emitFocusFilter();
      return;
    }
    if (preferredPath && typeof this.app.vault.adapter?.exists === "function") {
      try {
        if (await this.app.vault.adapter.exists(preferredPath)) {
          await this.app.workspace.openLinkText(preferredPath, "");
          emitFocusFilter();
          return;
        }
        if (legacyPath && (await this.app.vault.adapter.exists(legacyPath))) {
          await this.app.workspace.openLinkText(legacyPath, "");
          emitFocusFilter();
          return;
        }
      } catch {
        // Fall through to fallback creation / dashboard
      }
    }

    // G-P0-1: Fallback creation of Bases/PaperForge Hub.base when synced notes
    // or paperforge.json exist, so users are never locked out of PaperForge Hub.
    if (preferredPath) {
      const cleanSeg = (v?: string) =>
        (v || "")
          .trim()
          .replace(/\\/g, "/")
          .replace(/^\/+|\/+$/g, "");
      const resDir = cleanSeg(
        pathCfg?.resources_dir || this.settings.resources_dir || "Resources"
      );
      const litDir = cleanSeg(
        pathCfg?.literature_dir || this.settings.literature_dir || "Literature"
      );
      let litFolder =
        !resDir || litDir.includes("/")
          ? litDir || "Resources/Literature"
          : `${resDir}/${litDir || "Literature"}`;
      if (
        vaultBase &&
        litDir &&
        !fs.existsSync(path.join(vaultBase, litFolder)) &&
        fs.existsSync(path.join(vaultBase, litDir))
      ) {
        litFolder = litDir;
      }

      let hasPaperforgeJson = false;
      if (vaultBase) {
        try {
          hasPaperforgeJson = fs.existsSync(
            path.join(vaultBase, "paperforge.json")
          );
        } catch {
          hasPaperforgeJson = false;
        }
      }
      const hasSnapshotPapers = Boolean(
        this._baseSnapshotCache?.rows &&
        Object.keys(this._baseSnapshotCache.rows).length > 0
      );
      const litPrefix = `${litFolder}/`;
      const hasVaultLitNotes = Boolean(
        this.app.vault
          .getMarkdownFiles?.()
          ?.some((f) => f.path.replace(/\\/g, "/").startsWith(litPrefix))
      );
      let hasDiskLitNotes = false;
      if (
        !hasPaperforgeJson &&
        !hasSnapshotPapers &&
        !hasVaultLitNotes &&
        vaultBase
      ) {
        try {
          const litAbs = path.join(vaultBase, litFolder);
          if (fs.existsSync(litAbs)) {
            const entries = fs.readdirSync(litAbs);
            hasDiskLitNotes = entries.length > 0;
          }
        } catch {
          hasDiskLitNotes = false;
        }
      }

      if (
        hasPaperforgeJson ||
        hasSnapshotPapers ||
        hasVaultLitNotes ||
        hasDiskLitNotes
      ) {
        const escapedFolder = litFolder
          .replace(/\\/g, "/")
          .replace(/"/g, '\\"');
        const canonicalBaseYaml = [
          "# paperforge-base-schema: 2",
          "filters:",
          "  and:",
          `    - file.inFolder("${escapedFolder}")`,
          '    - file.ext == "md"',
          '    - "!zotero_key.isEmpty()"',
          "properties:",
          "  zotero_key:",
          "    displayName: Zotero Key",
          "  title:",
          "    displayName: 标题",
          "  year:",
          "    displayName: 年份",
          "  first_author:",
          "    displayName: 第一作者",
          "  journal:",
          "    displayName: 期刊",
          "  impact_factor:",
          "    displayName: IF",
          "  projects:",
          "    displayName: 项目归属",
          "  has_pdf:",
          "    displayName: PDF",
          "  ocr_status:",
          "    displayName: 状态",
          "views:",
          "  - type: paperforge-table",
          "    name: 文献库",
          "    order:",
          "      - title",
          "      - first_author",
          "      - year",
          "      - journal",
          "      - impact_factor",
          "      - projects",
          "      - ocr_status",
          "",
        ].join("\n");

        try {
          if (typeof this.app.vault.createFolder === "function") {
            await this.app.vault.createFolder(baseDir).catch(() => undefined);
          }
          if (typeof this.app.vault.create === "function") {
            const created = await this.app.vault.create(
              preferredPath,
              canonicalBaseYaml
            );
            if (created && "extension" in created) {
              await openResolvedFile(created as TFile);
              return;
            }
          } else if (typeof this.app.vault.adapter?.write === "function") {
            const adapterAny = this.app.vault.adapter as unknown as {
              mkdir?: (p: string) => Promise<void>;
              write: (p: string, data: string) => Promise<void>;
            };
            await adapterAny.mkdir?.(baseDir).catch(() => undefined);
            await adapterAny.write(preferredPath, canonicalBaseYaml);
          } else if (vaultBase) {
            const absBaseFile = path.join(vaultBase, preferredPath);
            fs.mkdirSync(path.dirname(absBaseFile), { recursive: true });
            fs.writeFileSync(absBaseFile, canonicalBaseYaml, "utf8");
          }
          await this.app.workspace.openLinkText(preferredPath, "");
          emitFocusFilter();
          return;
        } catch {
          // If creation raced with another writer, try opening existing file
          const existing =
            this.app.vault.getAbstractFileByPath?.(preferredPath) ?? null;
          if (existing && "extension" in existing) {
            await openResolvedFile(existing as TFile);
            return;
          }
        }
      }
    }
    PaperForgeStatusView.open(this as any);
  }

  /** Open the unified Literature Hub Base focused directly on the managed Inbox (`pf-inbox`) view. */
  async openInboxBase(): Promise<void> {
    await this.openLiteratureBase({ filter: "inbox" });
  }

  private _startStateSeqWatcher(vaultBase: string): void {
    if (
      this._unloaded ||
      this._stateSeqWatcher ||
      !vaultBase ||
      !isConfigHydrated()
    )
      return;
    let indexesDir = "";
    try {
      indexesDir = resolveVaultPaths(vaultBase).indexesDir;
    } catch {
      return;
    }
    if (!indexesDir || !fs.existsSync(indexesDir)) return;
    const seqFile = path.join(indexesDir, ".state-seq.json");
    this._stateSeqFile = seqFile;
    try {
      this._stateSeqWatcher = fs.watch(indexesDir, (_event, filename) => {
        if (!filename || filename === ".state-seq.json") {
          this._scheduleStateSeqDebounce();
        }
      });
    } catch (err) {
      this._stateSeqWatcher = null;
      this._logBackgroundError("state-seq.watch", err);
    }
    this._ensureStateSeqReconciliation();
    this._scheduleStateSeqDebounce();
  }

  private _startAgentSessionsWatcher(): void {
    if (this._unloaded || this._agentSessionsWatcher) return;
    const pfHome = resolvePaperForgeHomeDir();
    const stateDir = path.join(pfHome, "state");
    const schedulePresenceRefresh = () => {
      if (this._unloaded) return;
      if (this._agentSessionsWatchTimer) {
        clearTimeout(this._agentSessionsWatchTimer);
      }
      this._agentSessionsWatchTimer = setTimeout(() => {
        this._agentSessionsWatchTimer = null;
        if (!this._unloaded) {
          void this.refreshAgentPresence();
        }
      }, 120);
    };

    const attachStateWatcher = () => {
      if (this._unloaded || this._agentSessionsWatcher) return;
      if (!fs.existsSync(stateDir)) return;
      try {
        this._agentSessionsWatcher = fs.watch(stateDir, (_event, filename) => {
          if (!filename || filename === "agent-sessions.json") {
            schedulePresenceRefresh();
          }
        });
      } catch {
        this._agentSessionsWatcher = null;
      }
    };

    if (fs.existsSync(stateDir)) {
      attachStateWatcher();
      return;
    }

    if (fs.existsSync(pfHome) && !this._agentSessionsDirWatcher) {
      try {
        this._agentSessionsDirWatcher = fs.watch(pfHome, (_event, filename) => {
          if ((!filename || filename === "state") && fs.existsSync(stateDir)) {
            try {
              this._agentSessionsDirWatcher?.close?.();
            } catch {
              // ignore watcher close errors
            }
            this._agentSessionsDirWatcher = null;
            attachStateWatcher();
            schedulePresenceRefresh();
          }
        });
      } catch {
        this._agentSessionsDirWatcher = null;
      }
    }
  }

  private _resolveActivePaperKey(): { key: string; notePath?: string } | null {
    const pdfView = this._getActivePanelPdfView();
    if (pdfView) {
      const k = String(pdfView.getState?.()?.paperKey ?? "").trim();
      if (k) return { key: k };
    }
    const panelLeaf = this._resolveOrbPanelLeaf();
    const leafFile =
      (panelLeaf?.view as { file?: { path?: string } | null } | undefined)
        ?.file ?? null;
    const activeFile = panelLeaf
      ? leafFile
      : (this.app.workspace.getActiveFile?.() ?? null);
    if (activeFile?.path) {
      const cached = this._resolvePaperByPath(activeFile.path);
      if (cached) {
        return { key: cached.zotero_key, notePath: activeFile.path };
      }
    }
    return null;
  }

  openSettingsControlCenter(targetTab?: string): boolean {
    const tab = this._settingTab;
    const settingApp = this.app as unknown as {
      setting?: {
        open?: unknown;
        openTabById?: unknown;
      };
    };
    const setting = settingApp.setting;
    const openSettings =
      typeof setting?.open === "function"
        ? setting.open.bind(setting)
        : undefined;
    const openTab =
      typeof setting?.openTabById === "function"
        ? (setting.openTabById as (id: string) => void).bind(setting)
        : undefined;
    if (!tab || !openSettings || !openTab) {
      pfNotify(this, t("main_settings_nav_unavailable"), 6000);
      return false;
    }
    const destTab = targetTab?.trim() || "overview";
    const tabAny = tab as unknown as {
      activeTab?: string;
      _setupJourneyDismissedForSession?: boolean;
      display?: () => void;
    };
    tabAny.activeTab = destTab;
    if (destTab !== "overview") {
      tabAny._setupJourneyDismissedForSession = true;
    }
    // An explicit Control Center open lands on targetTab (default overview),
    // overriding any previously saved navigation memory.
    this.settings._navMemory = { destination: destTab };
    void this.saveSettings();
    // Obsidian 1.14 requirement: openTabById before setting.open()
    const found = openTab("paperforge");
    tabAny.activeTab = destTab;
    openSettings();
    return found !== null && found !== undefined;
  }

  cycleUiThemeMode(): void {
    const order = ["obsidian", "asterlab", "zinc", "warm"] as const;
    const cur = this.settings?.ui_theme_mode;
    const idx = order.indexOf(
      cur === "asterlab" || cur === "zinc" || cur === "warm" ? cur : "obsidian"
    );
    const next = order[(idx + 1) % order.length];
    this.settings.ui_theme_mode = next;
    this.applyUiThemeMode();
    void this.saveSettings();
  }

  cycleUiDensity(): void {
    const order = ["compact", "default", "comfortable"] as const;
    const cur = this.settings?.ui_density;
    const idx = order.indexOf(
      cur === "compact" || cur === "comfortable" ? cur : "default"
    );
    const next = order[(idx + 1) % order.length];
    this.settings.ui_density = next;
    this.applyUiThemeMode();
    void this.saveSettings();
  }

  toggleLiquidGlass(): void {
    this.settings.ui_liquid_glass = this.settings.ui_liquid_glass === false;
    this.applyUiThemeMode();
    void this.saveSettings();
  }

  toggleReduceMotion(): void {
    this.settings.reduce_motion = !this.settings.reduce_motion;
    this.applyUiThemeMode();
    void this.saveSettings();
  }

  async triggerBuildEmbeddings(skipConfirm = false): Promise<void> {
    const client = this.getClient();
    if (client.isOperationActive?.()) {
      pfNotify(
        this,
        t("embed_already_running") || "Vector build is already in progress."
      );
      return;
    }

    const executeBuild = async (): Promise<void> => {
      try {
        pfNotify(
          this,
          t("embed_activity_building") ||
            t("activity_embed") ||
            "Building vector retrieval index..."
        );
        let sawCancelled = false;
        const result = await client.runAction(
          {
            action_id: "embed.build",
            scope: { kind: "all" },
            confirm: "embed.build",
          },
          {
            onEvent: (event) => {
              if (event.event === "cancelled") sawCancelled = true;
              if (event.event === "progress") {
                this._embedProgress = {
                  current: Number(event.current ?? this._embedProgress.current),
                  total: Number(event.total ?? this._embedProgress.total),
                  key: String(event.item_id ?? this._embedProgress.key),
                };
              }
            },
          }
        );
        if (result.ok) {
          pfNotify(
            this,
            t("embed_build_complete") ||
              t("feat_build_complete") ||
              "Vector index build complete."
          );
        } else if (result.cancelled || sawCancelled) {
          pfNotify(
            this,
            t("embed_build_stopped") || "Build stopped. Run again to resume.",
            8000
          );
        } else {
          const payload = result.payload as Record<string, unknown> | null;
          const payloadError = payload?.error as
            | { message?: unknown }
            | undefined;
          const reason =
            typeof payload?.availability_reason === "string"
              ? payload.availability_reason
              : typeof payloadError?.message === "string"
                ? payloadError.message
                : `exit code ${result.exitCode}`;
          const formatted = formatHumanError(reason) || reason;
          pfNotify(
            this,
            (
              t("sr_build_failed_notice") ||
              "Vector index build failed: {detail}"
            ).replace("{detail}", formatted),
            8000
          );
        }
      } catch (err) {
        const msg =
          formatHumanError(err) ||
          (err instanceof Error ? err.message : String(err));
        pfNotify(
          this,
          (
            t("sr_build_failed_notice") || "Vector index build failed: {detail}"
          ).replace("{detail}", msg),
          8000
        );
      }
    };

    if (skipConfirm) {
      await executeBuild();
      return;
    }

    new PaperForgeConfirmModal(
      this.app,
      {
        title:
          t("embed_confirm_title") ||
          t("cmd_build_embeddings") ||
          "Build vector retrieval index",
        effectLabel:
          t("embed_confirm_body") ||
          "Generate or update vector embeddings for all OCR-completed papers in the library.",
        confirmLabel: t("feat_build_btn") || "Build",
        cancelLabel: t("maintenance_confirm_cancel") || "Cancel",
      },
      () => {
        void executeBuild();
      }
    ).open();
  }

  private _registerExtendedCommands(): void {
    this.addCommand({
      id: "paperforge-orb-search",
      name:
        getActiveLang() === "zh"
          ? "PaperForge: 悬浮球快速检索"
          : "PaperForge: Orb Quick Search",
      hotkeys: [{ modifiers: ["Alt"], key: "k" }],
      callback: () => {
        if (
          !this._floatingOrb ||
          !this._floatingOrb.getElement()?.isConnected
        ) {
          this._mountFloatingOrb();
        }
        this._floatingOrb?.toggleMorphSearch();
      },
    });
    this.addCommand({
      id: "paperforge-command-palette",
      name: t("cmd_command_palette") || "PaperForge: Unified Command Palette",
      callback: () => {
        new PaperForgeQuickSwitcherModal(this.app, this, "command").open();
      },
    });
    this.addCommand({
      id: "paperforge-open-current-pdf",
      name: t("cmd_open_current_pdf") || "Open current paper PDF",
      checkCallback: (checking: boolean) => {
        const ctx = this._resolveActivePaperKey();
        if (!ctx) return false;
        if (!checking) void this.openPaperPdf(ctx.key);
        return true;
      },
    });
    this.addCommand({
      id: "paperforge-ocr-current-paper",
      name: t("cmd_ocr_current_paper") || "Run OCR on current paper",
      checkCallback: (checking: boolean) => {
        const ctx = this._resolveActivePaperKey();
        if (!ctx) return false;
        if (!checking) {
          void this.requestOcrRun({ kind: "papers", keys: [ctx.key] });
        }
        return true;
      },
    });
    this.addCommand({
      id: "paperforge-build-embeddings",
      name: t("cmd_build_embeddings") || "Build vector retrieval index",
      callback: () => {
        void this.triggerBuildEmbeddings();
      },
    });
    this.addCommand({
      id: "paperforge-open-settings",
      name: t("cmd_open_settings") || "Open PaperForge Control Center",
      callback: () => {
        this.openSettingsControlCenter();
      },
    });
    this.addCommand({
      id: "paperforge-open-activity-center",
      name:
        getActiveLang() === "zh"
          ? "打开后台活动中心"
          : "Open Background Activity Center",
      callback: () => {
        this.toggleActivityCenter();
      },
    });
    this.addCommand({
      id: "paperforge-cycle-theme",
      name:
        t("cmd_cycle_theme") ||
        "Cycle theme palette (Obsidian / Minimal / Slate / Warm)",
      callback: () => {
        this.cycleUiThemeMode();
      },
    });
    this.addCommand({
      id: "paperforge-cycle-density",
      name:
        t("cmd_cycle_density") ||
        "Cycle UI spacing density (Compact / Default / Comfortable)",
      callback: () => {
        this.cycleUiDensity();
      },
    });
    this.addCommand({
      id: "paperforge-toggle-liquid-glass",
      name: t("cmd_toggle_liquid_glass") || "Toggle Liquid Glass translucency",
      callback: () => {
        this.toggleLiquidGlass();
      },
    });
    this.addCommand({
      id: "paperforge-toggle-reduce-motion",
      name: t("cmd_toggle_reduce_motion") || "Toggle Reduce Motion",
      callback: () => {
        this.toggleReduceMotion();
      },
    });
    this.addCommand({
      id: "paperforge-check-orphans",
      name: t("cmd_check_orphans") || "Check orphan literature workspaces",
      callback: () => {
        const vp =
          (
            this.app.vault.adapter as unknown as {
              basePath?: string;
            }
          ).basePath ?? "";
        checkOrphanState(this.app, this as any, vp);
      },
    });

    const specs = [
      {
        id: "paperforge-status-panel",
        title: t("guide_open") || "Open PaperForge Companion",
        category: t("cmd_cat_navigation") || "Navigation",
        icon: "book-open" as const,
        run: () => void PaperForgeStatusView.open(this as any),
      },
      {
        id: "paperforge-open-literature-base",
        title: t("base_open_hub") || "Open Literature Hub Base",
        category: t("cmd_cat_library") || "Library",
        icon: "layers" as const,
        run: () => void this.openLiteratureBase(),
      },
      ...(process.env.PF_INCLUDE_GALLERY !== "0"
        ? [
            {
              id: "open-ui-gallery",
              title:
                t("cmd_open_ui_gallery") || "Open UI Gallery & Design System",
              category: t("cmd_cat_appearance") || "Appearance",
              icon: "palette" as const,
              run: () => void this.openUiGallery(),
            },
          ]
        : []),
      {
        id: "focus-companion-search",
        title: t("cmd_focus_companion") || "Focus Companion search",
        category: t("cmd_cat_search") || "Search",
        icon: "search" as const,
        run: () => {
          void PaperForgeStatusView.open(this as any).then((v) =>
            v?._searchInput?.focus()
          );
        },
      },
      {
        id: "open-paper-split-reading",
        title: t("cmd_split_reading") || "Open current paper in split reading",
        category: t("cmd_cat_reading") || "Reading",
        icon: "columns-2" as const,
        run: () => {
          const ctx = this._resolveActivePaperKey();
          if (ctx) void this.openPaperSplitReading(ctx.key, ctx.notePath);
        },
      },
      {
        id: "paperforge-open-current-pdf",
        title: t("cmd_open_current_pdf") || "Open current paper PDF",
        category: t("cmd_cat_reading") || "Reading",
        icon: "book-open" as const,
        run: () => {
          const ctx = this._resolveActivePaperKey();
          if (ctx) void this.openPaperPdf(ctx.key);
        },
      },
      {
        id: "paperforge-ocr-current-paper",
        title: t("cmd_ocr_current_paper") || "Run OCR on current paper",
        category: "OCR",
        icon: "play" as const,
        run: () => {
          const ctx = this._resolveActivePaperKey();
          if (ctx) {
            void this.requestOcrRun({ kind: "papers", keys: [ctx.key] });
          }
        },
      },
      {
        id: "paperforge-sync",
        title: t("cmd_sync_library") || "Sync Zotero Library",
        category: t("cmd_cat_library") || "Library",
        icon: "refresh-cw" as const,
        run: () => this.triggerManualSync(),
      },
      {
        id: "paperforge-ocr",
        title: t("cmd_run_ocr_batch") || "Run OCR Batch",
        category: "OCR",
        icon: "sparkles" as const,
        run: () => void this.requestOcrRun(),
      },
      {
        id: "paperforge-build-embeddings",
        title: t("cmd_build_embeddings") || "Build vector retrieval index",
        category: t("cmd_cat_retrieval") || "Smart Retrieval",
        icon: "database" as const,
        run: () => void this.triggerBuildEmbeddings(),
      },
      {
        id: "paperforge-open-settings",
        title: t("cmd_open_settings") || "Open PaperForge Control Center",
        category: t("cmd_cat_system") || "System",
        icon: "settings" as const,
        run: () => {
          this.openSettingsControlCenter();
        },
      },
      {
        id: "paperforge-cycle-theme",
        title: t("cmd_cycle_theme") || "Cycle theme preset",
        category: t("cmd_cat_appearance") || "Appearance",
        icon: "palette" as const,
        run: () => this.cycleUiThemeMode(),
      },
      {
        id: "paperforge-cycle-density",
        title: t("cmd_cycle_density") || "Cycle UI spacing density",
        category: t("cmd_cat_appearance") || "Appearance",
        icon: "sliders" as const,
        run: () => this.cycleUiDensity(),
      },
      {
        id: "paperforge-toggle-liquid-glass",
        title: t("cmd_toggle_liquid_glass") || "Toggle Liquid Glass",
        category: t("cmd_cat_appearance") || "Appearance",
        icon: "sparkles" as const,
        run: () => this.toggleLiquidGlass(),
      },
      {
        id: "paperforge-toggle-reduce-motion",
        title: t("cmd_toggle_reduce_motion") || "Toggle Reduce Motion",
        category: t("cmd_cat_appearance") || "Appearance",
        icon: "eye" as const,
        run: () => this.toggleReduceMotion(),
      },
      {
        id: "paperforge-check-orphans",
        title: t("cmd_check_orphans") || "Check orphan literature workspaces",
        category: t("cmd_cat_maintenance") || "Maintenance",
        icon: "trash-2" as const,
        run: () => {
          const vp =
            (this.app.vault.adapter as unknown as { basePath?: string })
              .basePath ?? "";
          checkOrphanState(this.app, this as any, vp);
        },
      },
      {
        id: "paperforge-vault-upgrade",
        title: t("main_cmd_check_upgrade") || "Check Vault upgrade plan",
        category: t("cmd_cat_maintenance") || "Maintenance",
        icon: "wrench" as const,
        run: () => void this.openUpgradeModal(),
      },
    ];

    for (const s of specs) {
      this.commandRegistry.register(s);
    }
  }

  async openUiGallery(): Promise<void> {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    await PaperForgeGalleryView.open(this as any);
  }

  async updateNoteProperty(
    file: TFile,
    propName: string,
    value: string
  ): Promise<void> {
    if (!file || !propName) return;
    await this.app.fileManager.processFrontMatter(file, (fm) => {
      fm[propName] = value;
    });
  }

  private _applyThemeClassesToDoc(doc: Document | null | undefined): void {
    if (!doc?.body) return;
    const raw = this.settings?.ui_theme_mode;
    const mode =
      raw === "asterlab"
        ? "asterlab"
        : raw === "zinc"
          ? "zinc"
          : raw === "warm"
            ? "warm"
            : "obsidian";
    doc.body.classList.toggle("pf-theme-obsidian", mode === "obsidian");
    doc.body.classList.toggle("pf-theme-asterlab", mode === "asterlab");
    doc.body.classList.toggle("pf-theme-zinc", mode === "zinc");
    doc.body.classList.toggle("pf-theme-warm", mode === "warm");
    const rawDensity = this.settings?.ui_density;
    const density =
      rawDensity === "compact"
        ? "compact"
        : rawDensity === "comfortable"
          ? "comfortable"
          : "default";
    doc.body.classList.toggle("pf-density-compact", density === "compact");
    doc.body.classList.toggle("pf-density-default", density === "default");
    doc.body.classList.toggle(
      "pf-density-comfortable",
      density === "comfortable"
    );
    doc.body.classList.toggle(
      "pf-no-glass",
      this.settings?.ui_liquid_glass !== true
    );
    doc.body.classList.toggle(
      "pf-reduce-motion",
      this.settings?.reduce_motion === true
    );
  }

  private _triggerThemeSwitchGuard(doc?: Document | null): void {
    const targetDoc =
      doc ?? (typeof document !== "undefined" ? document : null);
    const body = targetDoc?.body;
    if (!body?.classList) return;
    body.classList.add("pf-theme-switching");
    const clear = () => {
      body.classList.remove("pf-theme-switching");
    };
    const raf =
      targetDoc?.defaultView?.requestAnimationFrame ??
      (typeof requestAnimationFrame === "function"
        ? requestAnimationFrame
        : null);
    if (typeof raf === "function") {
      raf(() => {
        raf(clear);
      });
    } else {
      setTimeout(clear, 32);
    }
  }

  applyUiThemeMode(): void {
    if (typeof document !== "undefined") {
      this._triggerThemeSwitchGuard(document);
      this._applyThemeClassesToDoc(document);
    }
    for (const win of Array.from(this._popoutWindows)) {
      if (win.closed) {
        this._popoutWindows.delete(win);
        continue;
      }
      this._triggerThemeSwitchGuard(win.document);
      this._applyThemeClassesToDoc(win.document);
    }
  }

  onunload() {
    this._unloaded = true;
    runtimeLogger.info("plugin", "plugin.unload", "PaperForge plugin unloaded");
    runtimeLogger.uninstallGlobalErrorCapture?.();
    void runtimeLogger.flush().catch(() => undefined);
    this.vaultStore?.reset();
    if (this._cssChangeRef) {
      const cssWs = (
        this.app as unknown as {
          workspace?: { offref?: (ref: unknown) => void };
        }
      )?.workspace;
      if (typeof cssWs?.offref === "function") {
        cssWs.offref(this._cssChangeRef);
      }
      this._cssChangeRef = null;
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("beforeunload", this._onBeforeUnload);
    }
    this._clearBgAssetRefreshTimer();
    this._closeStatusPopover();
    this._floatingOrb?.destroy();
    this._floatingOrb = null;
    this._lastOrbPanelLeaf = null;
    this._popMorphSearchScope();
    if (this._statusBarHeartbeat) {
      clearInterval(this._statusBarHeartbeat);
      this._statusBarHeartbeat = null;
    }
    if (this._settingTabRefreshThrottleTimer) {
      clearTimeout(this._settingTabRefreshThrottleTimer);
      this._settingTabRefreshThrottleTimer = null;
    }
    if (this._startupDeferTimer) {
      clearTimeout(this._startupDeferTimer);
      this._startupDeferTimer = null;
    }
    this._splitPdfLeaf = null;
    this._splitNoteLeaf = null;
    if (this._autoHealTimer) {
      clearTimeout(this._autoHealTimer);
      this._autoHealTimer = null;
    }
    try {
      this._settingTab?.hide?.();
    } catch {
      // ignore setting tab hide errors on unload
    }
    const clearClasses = (doc: Document | null | undefined) => {
      doc?.body?.classList?.remove(
        "pf-theme-obsidian",
        "pf-theme-asterlab",
        "pf-theme-zinc",
        "pf-theme-warm",
        "pf-density-compact",
        "pf-density-default",
        "pf-density-comfortable",
        "pf-no-glass",
        "pf-reduce-motion",
        "pf-theme-switching"
      );
    };
    this.layerStack?.clear();
    this.toastQueue?.destroy();
    if (typeof document !== "undefined") clearClasses(document);
    for (const win of this._popoutWindows) {
      win.document?.removeEventListener(
        "keydown",
        this._onLayerStackKeyDown,
        true
      );
      clearClasses(win.document);
    }
    this._popoutWindows.clear();
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    this._stopStateSeqWatcher();
    if (this._agentSessionsWatchTimer) {
      clearTimeout(this._agentSessionsWatchTimer);
      this._agentSessionsWatchTimer = null;
    }
    try {
      this._agentSessionsWatcher?.close?.();
    } catch {
      // ignore watcher close errors
    }
    this._agentSessionsWatcher = null;
    try {
      this._agentSessionsDirWatcher?.close?.();
    } catch {
      // ignore watcher close errors
    }
    this._agentSessionsDirWatcher = null;
    this._agentPresenceInFlight = null;
    this._unsubscribeDaemon?.();
    this._unsubscribeDaemon = null;
    this._daemonJobs.clear();
    this._client?.cancelActiveOperation();
    this._client?.shutdownTransport?.();
    // Reap ordinary (non-streamed) execute children so they do not outlive
    // the plugin/Window (issue #266).
    try {
      NodeProcessTransport.reapAllExecuteChildren();
    } catch {
      // ignore
    }
  }

  private _settingsBackupKey(): string {
    try {
      const appAny = this.app as unknown as {
        vault?: { getName?: () => unknown };
      };
      const vaultName = appAny?.vault?.getName?.();
      if (typeof vaultName === "string" && vaultName) {
        return `paperforge:settings-backup:${vaultName}`;
      }
    } catch {
      // Fall through to the shared backup key.
    }
    return "paperforge:settings-backup";
  }

  private _validSettingsSnapshot(
    value: unknown
  ): { [key: string]: unknown } | null {
    let parsed: unknown = value;
    if (typeof value === "string") {
      if (!value.trim()) return null;
      try {
        parsed = JSON.parse(value) as unknown;
      } catch {
        return null;
      }
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as { [key: string]: unknown };
    const keys = Object.keys(record);
    if (keys.length === 0) return null;
    if (!keys.some((key) => key in DEFAULT_SETTINGS)) return null;
    try {
      const serialized = JSON.stringify(record);
      if (!serialized || serialized === "{}") return null;
      const roundTripped = JSON.parse(serialized) as unknown;
      if (!roundTripped || typeof roundTripped !== "object") return null;
      return roundTripped as { [key: string]: unknown };
    } catch {
      return null;
    }
  }

  private _readSettingsBackup(): { [key: string]: unknown } | null {
    const appAny = this.app as unknown as {
      loadLocalStorage?: (key: string) => unknown;
    };
    if (typeof appAny?.loadLocalStorage !== "function") return null;
    try {
      return this._validSettingsSnapshot(
        appAny.loadLocalStorage(this._settingsBackupKey())
      );
    } catch {
      return null;
    }
  }

  private _writeSettingsBackup(dataToSave: { [key: string]: unknown }): void {
    const redacted: { [key: string]: unknown } = {};
    for (const key of Object.keys(dataToSave)) {
      if (/(api[_-]?key|secret|token|password)/i.test(key)) continue;
      redacted[key] = dataToSave[key];
    }
    const valid = this._validSettingsSnapshot(redacted);
    if (!valid) return;
    const existing = this._readSettingsBackup();
    if (existing) {
      const knownCount = (value: { [key: string]: unknown }): number =>
        Object.keys(value).filter((key) => key in DEFAULT_SETTINGS).length;
      if (knownCount(existing) > knownCount(valid)) return;
    }
    const appAny = this.app as unknown as {
      saveLocalStorage?: (key: string, value: unknown) => void;
    };
    if (typeof appAny?.saveLocalStorage !== "function") return;
    try {
      // Local-only storage: the backup must never land in the vault
      // (.obsidian) where sync tools would copy it publicly.
      appAny.saveLocalStorage(this._settingsBackupKey(), valid);
    } catch {
      // Best-effort: the primary saveData already succeeded.
    }
  }

  async loadSettings() {
    let saved: { [key: string]: unknown } = {};
    try {
      const loadedSaved = (await this.loadData()) as {
        [key: string]: unknown;
      };
      if (loadedSaved && typeof loadedSaved === "object") {
        saved = loadedSaved;
      }
    } catch {
      saved = {};
    }
    const validSavedSnapshot = this._validSettingsSnapshot(saved);
    const backupSnapshot = validSavedSnapshot
      ? null
      : this._readSettingsBackup();
    const restoredFromBackup = backupSnapshot !== null;
    const effectiveSaved = validSavedSnapshot ?? backupSnapshot ?? saved;
    this._unknownSettingsExtras = {};
    const sanitizedSaved: Record<string, unknown> = {};
    if (effectiveSaved && typeof effectiveSaved === "object") {
      for (const [k, v] of Object.entries(effectiveSaved)) {
        if (LEGACY_PLAINTEXT_SECRET_KEYS.has(k)) {
          continue;
        }
        sanitizedSaved[k] = v;
        if (!(k in DEFAULT_SETTINGS)) {
          this._unknownSettingsExtras[k] = v;
        }
      }
    }
    this.settings = Object.assign({}, DEFAULT_SETTINGS, sanitizedSaved);
    this.settings.vector_db_api_key = "";
    if (this.settings.features && DEFAULT_SETTINGS.features) {
      this.settings.features = Object.assign(
        {},
        DEFAULT_SETTINGS.features,
        this.settings.features || {}
      );
    }
    if (!this.settings.frozen_skills) {
      this.settings.frozen_skills = {};
    }

    // Existing installations predate the Setup Journey. The previous rollout
    // wrote the new default false into their data, so migrate only profiles
    // that genuinely finished library setup (`last_seen_version` + ready library)
    // and never started the journey — never fresh vaults with `vault_path` or
    // `setup_required` / `library.zotero_missing` capability caches.
    const savedCap = effectiveSaved.capabilityState as
      | Record<string, { user_state?: string; capability_state?: string }>
      | undefined;
    const savedLibReady =
      savedCap?.library?.user_state === "ready" ||
      savedCap?.library?.capability_state === "ready";
    const vaultBase = (
      this.app?.vault?.adapter as unknown as { basePath?: string } | undefined
    )?.basePath;
    let hasLegacyConfigOnDisk = false;
    if (vaultBase) {
      try {
        hasLegacyConfigOnDisk = fs.existsSync(
          path.join(vaultBase, "paperforge.json")
        );
      } catch {
        hasLegacyConfigOnDisk = false;
      }
    }
    const establishedInstall =
      (Boolean(effectiveSaved.last_seen_version) && savedLibReady) ||
      (hasLegacyConfigOnDisk &&
        !savedLibReady &&
        !effectiveSaved.capabilityState);
    if (
      effectiveSaved._setup_complete === false &&
      (establishedInstall || hasLegacyConfigOnDisk) &&
      effectiveSaved._setup_journey_started !== true
    ) {
      this.settings._setup_complete = true;
      void this.saveSettings();
    } else if (restoredFromBackup) {
      void this.saveSettings().catch(() => undefined);
    }
  }

  async syncCredentialFlagsFromKeyring(): Promise<boolean> {
    try {
      const authMap = await this.getClient().authStatusAll?.();
      if (!authMap || typeof authMap !== "object") return false;
      const map: ReadonlyArray<[string, string]> = [
        ["_paddleocr_configured", "ocr"],
        ["_vector_db_configured", "embedding"],
        ["_easyscholar_configured", "easyscholar"],
        ["_trans_configured", "trans"],
      ];
      const states = authMap.states;
      const backendLocked = authMap.backendLocked === true;
      let changed = false;
      for (const [flag, kind] of map) {
        const slotState = states?.[kind];
        // Never clear existing configured flags when keyring is locked or slot status is unknown.
        if (slotState === "unknown") continue;
        if (backendLocked && authMap[kind] !== true) continue;
        if (slotState === "configured") {
          if (Boolean(this.settings[flag]) !== true) {
            this.settings[flag] = true;
            changed = true;
          }
          continue;
        }
        if (slotState === "missing") {
          if (Boolean(this.settings[flag]) !== false) {
            this.settings[flag] = false;
            changed = true;
          }
          continue;
        }
        if (
          typeof authMap[kind] === "boolean" &&
          Boolean(this.settings[flag]) !== authMap[kind]
        ) {
          this.settings[flag] = authMap[kind];
          changed = true;
        }
      }
      if (changed) void this.saveSettings().catch(() => undefined);
      return changed;
    } catch {
      return false;
    }
  }

  /** Hydrate display mirrors asynchronously AFTER Obsidian layout is ready (never blocks onload). */
  private async _hydrateConfigMirrors(vaultPath: string): Promise<void> {
    if (!vaultPath) return;
    try {
      const prevSystemDir = this.settings.system_dir;
      const list = await this.getClient().configList();
      applyPathConfigFromList(this.settings, list.fields);
      const findField = (key: string) => list.fields.find((f) => f.key === key);
      const pick = (key: string) => findField(key)?.value;
      const localEnabled = pick("local_embedding_enabled");
      if (localEnabled != null) {
        this.settings.local_embedding_enabled =
          String(localEnabled).toLowerCase() === "true";
      }
      for (const key of [
        "vector_db_api_base",
        "vector_db_api_model",
        "vector_db_provider_type",
        "vector_db_dimensions",
        "paddleocr_job_url",
        "paddleocr_model",
        "ocr_provider",
        "mineru_ocr_mode",
        "mineru_api_url",
        "trans_provider",
        "trans_base_url",
        "trans_model",
        "trans_font_preset",
        "trans_target_lang",
        "trans_default_view",
        "domain_mode",
        "journal_metrics_mode",
        "fetch_default_collection",
        "fetch_unpaywall_email",
        "agent_platform",
        "zotero_data_dir",
      ]) {
        const field = findField(key);
        if (field !== undefined) {
          this.settings[key] = String(field.value ?? "").trim();
        }
      }
      const zoteroMode = String(pick("zotero_source_mode") ?? "").trim();
      if (zoteroMode === "sqlite" || zoteroMode === "bbt") {
        this.settings.zotero_source_mode = zoteroMode;
      }
      const zoteroColsField = findField("zotero_selected_collections");
      if (zoteroColsField !== undefined) {
        const raw = zoteroColsField.value;
        if (raw == null || String(raw).trim() === "") {
          this.settings.zotero_selected_collections = [];
        } else {
          const parsed = parseZoteroScopeStoredValue(raw);
          if (parsed) this.settings.zotero_selected_collections = parsed;
        }
      }
      const platformField = list.fields.find((f) => f.key === "agent_platform");
      this.agentPlatformChoices = platformField?.choices ?? [];
      await this.syncCredentialFlagsFromKeyring();
      if (
        this.settings.system_dir === ".paperforge" &&
        prevSystemDir !== ".paperforge"
      ) {
        void this.saveSettings().catch(() => undefined);
      }
      this._needsConfigMigration = false;
      this._refreshSettingTabIfOpen();
    } catch (err) {
      const msg = String(
        (err as { message?: unknown })?.message ?? err ?? ""
      ).toLowerCase();
      if (
        msg.includes("config.migration_required") ||
        msg.includes("migration_required")
      ) {
        this._needsConfigMigration = true;
        this._refreshSettingTabIfOpen();
      }
      // Display mirrors keep defaults until backend is reachable
    }
  }

  async saveSettings(): Promise<void> {
    const run = async (): Promise<void> => {
      const dataToSave: Record<string, unknown> = {};
      if (!this.settings || typeof this.settings !== "object") {
        return;
      }
      // Preserve unknown/future/legacy keys already present in data.json so upgrades/rollbacks never drop them,
      // while stripping any legacy plaintext secret keys from persisted plugin data.
      for (const [k, v] of Object.entries(this._unknownSettingsExtras ?? {})) {
        if (LEGACY_PLAINTEXT_SECRET_KEYS.has(k)) continue;
        if (!(k in DEFAULT_SETTINGS)) {
          dataToSave[k] = v;
        }
      }
      for (const k of Object.keys(this.settings)) {
        if (LEGACY_PLAINTEXT_SECRET_KEYS.has(k)) continue;
        if (!(k in DEFAULT_SETTINGS)) {
          dataToSave[k] = this.settings[k];
        }
      }
      for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (key in this.settings) {
          dataToSave[key] = this.settings[key];
        }
      }
      if (!this._validSettingsSnapshot(dataToSave)) {
        return;
      }
      dataToSave.vector_db_api_key = "";
      await this.saveData(dataToSave);
      this._writeSettingsBackup(dataToSave);
    };
    const baseChain = this._saveSettingsChain ?? Promise.resolve();
    const next = baseChain.then(run, run);
    this._saveSettingsChain = next.catch(() => undefined);
    return next;
  }

  private _checkReleaseNotes() {
    const currentVersion = this.manifest.version;
    const seen = this.settings.last_seen_version;
    // A fresh profile has no previous version to compare against: release
    // notes for an upgrade they never ran are noise before first setup.
    if (!seen || seen === currentVersion) return;
    // Non-blocking: record pending release notes for an inline banner in
    // Settings / Help instead of interrupting startup with an unsolicited Modal.
    this._pendingReleaseNotesVersion = currentVersion;
  }

  openQuickGuideModal(initialTab: QuickGuideTabId = "hub"): void {
    const version = this.manifest?.version ?? "";
    const settingsRec = this.settings as unknown as Record<string, unknown>;
    new QuickGuideModal(this.app, {
      initialTab,
      version,
      ocrConfigured: Boolean(
        settingsRec._paddleocr_configured || settingsRec.mineru_configured
      ),
      onComplete: () => {
        if (this.settings._onboarding_guide_seen !== true) {
          this.settings._onboarding_guide_seen = true;
          void this.saveSettings();
        }
      },
      onOpenQuickKey: (onSaved) => this.openQuickKeyModal(onSaved),
      onOpenSettingsTab: (tabId: string) => {
        const appAny = this.app as unknown as {
          setting?: { open?: () => void; openTabById?: (id: string) => void };
        };
        appAny.setting?.open?.();
        appAny.setting?.openTabById?.(this.manifest?.id ?? "paperforge");
        const tabObj = (
          this as unknown as {
            _settingTab?: { activeTab?: string; display?: () => void };
          }
        )._settingTab;
        if (tabObj) {
          tabObj.activeTab = tabId;
          tabObj.display?.();
        }
      },
      onOpenFeedback: () => this.openFeedbackModal("bug", true),
    }).open();
  }

  /**
   * Called once when Express Setup transitions `_setup_complete` from false to true.
   * Stamps `last_seen_version` so brand-new users never get a What's New prompt,
   * and opens the one-time onboarding `QuickGuideModal`.
   */
  maybeShowFirstRunOnboardingGuide(): void {
    const currentVersion = this.manifest?.version ?? "";
    let changed = false;
    if (currentVersion && !this.settings.last_seen_version) {
      this.settings.last_seen_version = currentVersion;
      changed = true;
    }
    if (this.settings._onboarding_guide_seen === true) {
      if (changed) void this.saveSettings();
      return;
    }
    const ws = this.app?.workspace as
      | { onLayoutReady?: (cb: () => void) => void }
      | undefined;
    if (typeof ws?.onLayoutReady !== "function") {
      if (changed) void this.saveSettings();
      return;
    }
    if (changed) void this.saveSettings();
    ws.onLayoutReady(() => {
      const timer = setTimeout(() => {
        if (this._unloaded) return;
        if (this.settings._onboarding_guide_seen === true) return;
        this.openQuickGuideModal("hub");
      }, 300);
      if (
        typeof timer === "object" &&
        timer !== null &&
        typeof (timer as { unref?: () => void }).unref === "function"
      ) {
        (timer as { unref: () => void }).unref();
      }
    });
  }

  openQuickKeyModal(onSaved?: () => void): void {
    const settingsRec = this.settings as unknown as Record<string, unknown>;
    new QuickKeyModal(this.app, {
      hasExistingToken: Boolean(settingsRec._paddleocr_configured),
      notifyHost: this,
      onSaved,
      onSaveToken: async (sanitizedToken: string) => {
        const cli = this.getClient?.();
        if (!cli || typeof cli.configSet !== "function") {
          const isZh = getActiveLang() === "zh";
          throw new Error(
            isZh
              ? "本地服务尚未启动，请先在「概览」点击开启后再保存密钥"
              : "Local service is not running. Start it in Overview before saving the key."
          );
        }
        await cli.configSet("paddleocr_token", sanitizedToken);
        this.settings.ocr_provider = "paddleocr";
        settingsRec._paddleocr_configured = true;
        await this.saveSettings();
      },
    }).open();
  }

  openFeedbackModal(
    defaultCategory: FeedbackCategory = "bug",
    defaultIncludeDiagnostics = true
  ): void {
    const settingsRec = this.settings as unknown as Record<string, unknown>;
    const snap = this._baseSnapshotCache;
    const vaultNoteCount = snap?.rows
      ? Object.keys(snap.rows).length
      : undefined;
    const customRelayUrl = String(settingsRec.feedback_relay_url ?? "").trim();
    const defaultRelayKey = String(
      process.env.PF_DEFAULT_FEEDBACK_KEY ?? ""
    ).trim();
    const defaultRelayUrl = String(
      process.env.PF_DEFAULT_FEEDBACK_URL ||
        "https://dev.asterlab.party/api/paperforge-feedback"
    ).trim();
    const resolvedRelayUrl = customRelayUrl
      ? customRelayUrl
      : defaultRelayKey
        ? defaultRelayUrl
        : "";
    const resolvedRelayKey = customRelayUrl
      ? String(settingsRec.feedback_relay_key ?? "").trim()
      : defaultRelayKey;
    new FeedbackModal(this.app, {
      pluginVersion: this.manifest?.version ?? "unknown",
      ocrConfigured: Boolean(
        settingsRec._paddleocr_configured || settingsRec.mineru_configured
      ),
      ocrEngine: String(this.settings.ocr_provider ?? "native_pdf"),
      fetchMode: String(settingsRec.fetch_identity ?? "auto"),
      vaultNoteCount,
      relayUrl: resolvedRelayUrl,
      relayKey: resolvedRelayKey,
      defaultCategory,
      defaultIncludeDiagnostics,
      getClient: () => this.getClient?.() ?? null,
      notifyHost: this,
      saveBundleToVault: async (filename, zipBytes) => {
        const adapterAny = this.app?.vault?.adapter as
          | { getBasePath?: () => string; basePath?: string }
          | undefined;
        const vp =
          typeof adapterAny?.getBasePath === "function"
            ? adapterAny.getBasePath()
            : typeof adapterAny?.basePath === "string"
              ? adapterAny.basePath
              : "";
        if (!vp) return null;
        try {
          const outDir = path.join(vp, ".paperforge", "diagnostics");
          fs.mkdirSync(outDir, { recursive: true });
          const outPath = path.join(outDir, filename);
          fs.writeFileSync(outPath, Buffer.from(zipBytes));
          return outPath;
        } catch {
          return null;
        }
      },
    }).open();
  }

  private _scheduleStartupGuidance(): void {
    const currentVersion = this.manifest?.version ?? "";
    if (!currentVersion) return;
    // Never interrupt fresh first-run setup (Welcome / Express Setup owns it).
    if (this.settings._setup_complete === false) return;

    const prevVersion = this.settings.last_seen_version || "";
    const upgradeTier = classifyUpgradeTier(prevVersion, currentVersion);
    if (upgradeTier === null) return;

    // Record pending release notes for the lightweight Settings topbar pill
    // across all SemVer upgrade tiers (`major` / `minor` / `patch`).
    this._pendingReleaseNotesVersion = currentVersion;

    // Scheme A contract: ONLY `X` (major) or `Y` (minor) upgrades auto-pop
    // the illustrated What's New modal. `Z` (patch) stays silent in the topbar.
    if (!shouldAutoPopupReleaseNotes(prevVersion, currentVersion)) return;

    const ws = this.app?.workspace as
      | { onLayoutReady?: (cb: () => void) => void }
      | undefined;
    if (typeof ws?.onLayoutReady !== "function") return;
    ws.onLayoutReady(() => {
      const timer = setTimeout(() => {
        if (this._unloaded) return;
        if (!this._pendingReleaseNotesVersion) return;
        this.openReleaseNotesModal();
      }, 2500);
      if (
        typeof timer === "object" &&
        timer !== null &&
        typeof (timer as { unref?: () => void }).unref === "function"
      ) {
        (timer as { unref: () => void }).unref();
      }
    });
  }

  openReleaseNotesModal(): void {
    const currentVersion =
      this._pendingReleaseNotesVersion || this.manifest.version;
    const prevVersion = this._pendingReleaseNotesVersion
      ? this.settings.last_seen_version || ""
      : "";
    const releaseNotesData = require("./release-notes.json") as {
      versions?: ReleaseNoteEntry[];
    };
    const versions = Array.isArray(releaseNotesData.versions)
      ? releaseNotesData.versions
      : [];
    const plan = resolveReleaseNotesPlan(prevVersion, currentVersion, versions);

    new WhatsNewModal(this.app, {
      plan,
      layerStack: this.layerStack,
      onOpenQuickGuide: () => this.openQuickGuideModal("hub"),
      onAction: (tabId: string) => {
        const appAny = this.app as unknown as {
          setting?: { open?: () => void; openTabById?: (id: string) => void };
        };
        appAny.setting?.open?.();
        appAny.setting?.openTabById?.(this.manifest?.id ?? "paperforge");
        const tabObj = (
          this as unknown as {
            _settingTab?: { activeTab?: string; display?: () => void };
          }
        )._settingTab;
        if (tabObj) {
          tabObj.activeTab = tabId;
          tabObj.display?.();
        }
      },
      onAcknowledge: () => {
        this.dismissPendingReleaseNotes();
      },
    }).open();
  }
}

/**
 * Intercept clicks on external OS `pdf_path` wikilinks in Obsidian Properties
 * so Obsidian does not fail with "File name cannot contain any of the following characters".
 */
export function tryHandleExternalPdfLinkClick(
  evt: MouseEvent,
  ctx: {
    app: App;
    baseSnapshot: BaseTableSnapshotDto | null;
    openPaperPdf: (paperKey: string) => Promise<void> | void;
  }
): boolean {
  if (evt.button !== 0) return false;
  const target = evt.target as HTMLElement | null;
  if (!target || typeof target.closest !== "function") return false;

  const pdfPropLink = target.closest(
    '.metadata-property[data-property-key="pdf_path"] .internal-link, ' +
      '.metadata-property[data-property-key="pdf_path"] .metadata-link-inner, ' +
      '.metadata-property[data-property-key="pdf_path"] .metadata-link, ' +
      '.metadata-property[data-property-key="pdf_path"] .multi-select-pill-content'
  ) as HTMLElement | null;
  const internalLink = pdfPropLink
    ? null
    : (target.closest(
        ".internal-link, .cm-hmd-internal-link"
      ) as HTMLElement | null);
  const linkEl = pdfPropLink ?? internalLink;
  if (!linkEl) return false;

  const activeFile = ctx.app?.workspace?.getActiveFile?.();
  const activeFm = activeFile
    ? ctx.app?.metadataCache?.getFileCache?.(activeFile)?.frontmatter
    : undefined;
  let rawHref = (
    linkEl.getAttribute("data-href") ||
    linkEl.getAttribute("href") ||
    linkEl.textContent ||
    ""
  ).trim();
  if (
    pdfPropLink &&
    typeof activeFm?.pdf_path === "string" &&
    activeFm.pdf_path.trim()
  ) {
    rawHref = activeFm.pdf_path.trim();
  }
  const cleanPath = rawHref
    .replace(/^\[\[/, "")
    .replace(/\]\]$/, "")
    .replace(/^absolute:/i, "")
    .replace(/^file:\/\/\/?/i, (m) => (m === "file:///" ? "" : "/"))
    .trim();
  if (!cleanPath) return false;

  const isExternalOsPath =
    /^[A-Za-z]:[/\\]/.test(cleanPath) ||
    cleanPath.startsWith("/") ||
    /^file:\/\//i.test(rawHref);
  const isPdfPropertyOutsideVault =
    Boolean(pdfPropLink) &&
    cleanPath.toLowerCase().endsWith(".pdf") &&
    !ctx.app?.vault?.getAbstractFileByPath?.(cleanPath.replace(/\\/g, "/"));

  if (
    !isPdfPropertyOutsideVault &&
    !(isExternalOsPath && cleanPath.toLowerCase().endsWith(".pdf"))
  ) {
    return false;
  }

  evt.preventDefault();
  evt.stopPropagation();
  if (typeof evt.stopImmediatePropagation === "function") {
    evt.stopImmediatePropagation();
  }

  let zoteroKey = "";
  if (activeFile?.path) {
    const fm = activeFm;
    if (typeof fm?.zotero_key === "string" && fm.zotero_key.trim()) {
      zoteroKey = fm.zotero_key.trim();
    }
    if (!zoteroKey && ctx.baseSnapshot?.rows) {
      const normActive = activeFile.path.replace(/\\/g, "/");
      for (const row of Object.values(ctx.baseSnapshot.rows)) {
        if ((row.main_note_path || "").replace(/\\/g, "/") === normActive) {
          zoteroKey = row.zotero_key;
          break;
        }
      }
    }
    if (!zoteroKey && activeFile.basename) {
      const m = activeFile.basename.match(/^([A-Za-z0-9]{8})(?:\s+-|$)/);
      if (m) zoteroKey = m[1];
    }
  }

  if (zoteroKey) {
    void ctx.openPaperPdf(zoteroKey);
    return true;
  }

  if (fs.existsSync(cleanPath)) {
    try {
      const { shell } = require("electron") as {
        shell?: { openPath?: (p: string) => Promise<string> };
      };
      if (typeof shell?.openPath === "function") {
        void shell.openPath(cleanPath);
        return true;
      }
    } catch {
      // Non-Electron environment fallback
    }
  }
  pfNotify(
    ctx,
    t("paper_note_missing") || "PDF link cannot be opened directly."
  );
  return true;
}
