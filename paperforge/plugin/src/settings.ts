import {
  PluginSettingTab,
  App,
  Setting,
  setTooltip,
  MarkdownRenderer,
  Component,
  requestUrl,
} from "obsidian";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { isPaperMissingPdf } from "./constants";
import { migrateLegacySecret } from "./services/secret-storage";
import { pfNotify } from "./services/notify";
import {
  MAX_CHECKSUMS_BYTES,
  createObsidianRequestFetcher,
  getLastNativeDaemonError,
  importOfflineDaemonBinary,
  managedNativeDaemonPath,
  resolveNativeDaemonBinary,
  syncStableDaemonEntry,
} from "./services/native-daemon";
import { ensureCompanionBinaryById } from "./services/companion-bins";
import {
  t,
  setLanguage,
  setLanguagePreference,
  getLanguagePreference,
  langFromApp,
  getActiveLang,
  type LanguagePreference,
} from "./i18n";
import {
  classifyVaultUpgradeSyncError,
  formatElapsedDuration,
  formatHumanError,
  resolveActionableError,
  sanitizeApiKeyInput,
  type ActionableError,
} from "./services/feedback";
import { FeedbackModal, type FeedbackCategory } from "./views/feedback-modal";
import {
  QuickGuideModal,
  type QuickGuideTabId,
} from "./views/quick-guide-modal";
import { QuickKeyModal } from "./views/quick-key-modal";
import { resolveSetupDecision } from "./services/setup-decision-tree";
import {
  EMBEDDING_PRESETS,
  matchEmbeddingPresetId,
  renderDomainModePreview,
} from "./views/domain-preview";
import {
  renderAssetUpgradeCard,
  updateAssetUpgradeProgress,
} from "./views/asset-upgrade-card";
import {
  mountStorageExplorer,
  type StorageApiClient,
  type StorageExplorerHandle,
} from "./views/storage-explorer";
import type { ActiveBackgroundTask } from "./main";
import {
  evaluateZoteroImportScope,
  evaluateZoteroConfigReadback,
  normalizeZoteroScopeSelection,
  parseZoteroScopeStoredValue,
  zoteroScopeSelectionsEqual,
  type ZoteroScopeEvaluation,
} from "./services/zotero-import-scope";

interface InlineRenderOpts {
  inline?: boolean;
}

/** Translate raw provider/HTTP errors into plain beginner-friendly guidance. */
export interface ConflictCandidateLabelInput {
  filename: string;
  pages: number;
  pdf_role?: "main_candidate" | "uncertain" | "supplementary";
  path?: string;
  locator?: string;
}

export function extractCandidateParentTag(
  c: Pick<ConflictCandidateLabelInput, "path" | "locator">
): string {
  const raw = String(c.path || c.locator || "")
    .trim()
    .replace(/\\/g, "/");
  if (!raw) return "";
  const parts = raw.split("/").filter(Boolean);
  if (parts.length < 2) return "";
  return parts[parts.length - 2] || "";
}

export function formatConflictCandidateOptionLabel(
  c: ConflictCandidateLabelInput,
  isZh: boolean,
  disambiguateTag?: string
): string {
  const tag = disambiguateTag?.trim();
  const base = tag
    ? `${c.filename} (${c.pages}p) · [${tag}]`
    : `${c.filename} (${c.pages}p)`;
  switch (c.pdf_role) {
    case "main_candidate":
      return isZh ? `[推荐主稿] ${base}` : `[Recommended main] ${base}`;
    case "uncertain":
      return isZh ? `[待确认] ${base}` : `[Needs check] ${base}`;
    case "supplementary":
      return isZh ? `[补充材料] ${base}` : `[Supplementary] ${base}`;
    default:
      return base;
  }
}

export function formatProviderConnectionError(
  rawErr: string,
  kind: "ocr" | "embed",
  isZh: boolean
): string {
  const lower = String(rawErr || "").toLowerCase();
  if (
    lower.includes("401") ||
    lower.includes("unauthorized") ||
    lower.includes("invalid_api_key") ||
    lower.includes("invalid token") ||
    lower.includes("authentication")
  ) {
    return isZh
      ? "API Key 无效或已过期，请核对是否复制完整"
      : "API Key is invalid or expired. Please check and re-paste it.";
  }
  if (
    lower.includes("429") ||
    lower.includes("quota") ||
    lower.includes("rate limit") ||
    lower.includes("insufficient") ||
    lower.includes("balance")
  ) {
    return isZh
      ? "免费额度已用完或触发限流，请稍后再试或检查账户余额"
      : "Quota exceeded or rate-limited. Check provider balance or retry later.";
  }
  if (lower.includes("dimension") || lower.includes("dims")) {
    return isZh
      ? "模型向量维度变化，保存后在「智能检索」点击重建索引即可（不影响笔记与 OCR）"
      : "Embedding dimension changed. Rebuild the vector index in Smart Retrieval (notes & OCR stay untouched).";
  }
  if (lower.includes("404") || lower.includes("model_not_found")) {
    return isZh
      ? "模型名称或接口地址不匹配，建议先选用内置预设"
      : "Model or endpoint URL not found. Try selecting a built-in preset.";
  }
  if (
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("econnrefused") ||
    lower.includes("enotfound") ||
    lower.includes("network") ||
    lower.includes("connection")
  ) {
    return isZh
      ? "无法连接服务接口，请检查网络或代理设置"
      : "Cannot reach provider endpoint. Check network or proxy settings.";
  }
  if (
    lower.includes("config.migration_required") ||
    lower.includes("migration_required")
  ) {
    return t("err_human_config_migration_required");
  }
  if (lower.includes("no_python") || lower.includes("python")) {
    return isZh
      ? "请先点击第 1 步「启用计算引擎」，完成后再测通"
      : "Enable the Compute Engine in Step 1 first, then test connection.";
  }
  const compact = String(rawErr || "")
    .replace(/\s+/g, " ")
    .trim();
  const fallback =
    kind === "ocr"
      ? isZh
        ? "OCR 连通测试失败"
        : "OCR connection failed"
      : isZh
        ? "向量模型探测失败"
        : "Embedding probe failed";
  return compact ? `${fallback}：${compact.slice(0, 72)}` : fallback;
}

class SecretSaveError extends Error {
  readonly code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.name = "SecretSaveError";
    this.code = code;
  }
}

function isConfigMigrationRequiredError(err: unknown): boolean {
  const code = String((err as { code?: unknown })?.code ?? "").toLowerCase();
  const msg = String(
    (err as { message?: unknown })?.message ?? err ?? ""
  ).toLowerCase();
  return (
    code.includes("migration_required") ||
    msg.includes("config.migration_required") ||
    msg.includes("migration_required")
  );
}
import type {
  AgentPresenceSnapshotDto,
  KernelStateDto,
  LocalEmbedStatusDto,
  VaultUpgradePlanDto,
  ZoteroDetectDto,
} from "./client/paperforge-client";
import {
  renderVaultHealthBar,
  renderVaultHealthPanel,
} from "./views/vault-health-panel";
import {
  invalidateV21ClientCaches,
  mapLegacyTabToV21Tab,
  renderKernelDegradedBanner,
  renderV21FetchTab,
  renderV21KernelStorageTab,
  renderV21OcrEmbedTab,
  renderV21OverviewTab,
  renderV21ReadingTransTab,
  renderV21TopBar,
  renderV21ZoteroTab,
  type V21SettingsHost,
  type V21SettingsTabId,
} from "./settings-v21-layout";
import {
  exactDerivedOnlyKeys,
  exactNeedsReOcrKeys,
  formatAgentClientName,
  isSyntheticAgentClient,
  ocrStateBlocksRun,
  normalizeAgentPresenceSnapshot,
} from "./client/paperforge-client";
import {
  PaperForgeSettings,
  ProbeEnvelope,
  ActionPrimary,
  CapabilityModule,
  CAPABILITY_MODULES,
  createUnknownEnvelope,
  createStaleEnvelope,
  createInvalidEnvelope,
  isValidEnvelope,
  isEnvelopeStale,
  isReadyEnvelope,
  probeAction,
  setupAction,
  runtimeInstallAction,
  validatePersistedEnvelopes,
  classifyCapabilityAction,
  resolveMinEngineVersion,
} from "./constants";
import {
  renderStatusBadge,
  renderActivityRow,
  renderActionButton,
  renderDisclosure,
  renderErrorAnatomy,
  renderConfigurationSummary,
  renderImpactConfirmation,
  buildSupportDiagnostic,
  copySupportDiagnostic,
  captureLastKnown,
  shouldUpdateLastKnown,
  collectDiagnosticModules,
  type LastKnownState,
  type DiagnosticInput,
} from "./primitives";
import {
  scanBbtUnderProfiles,
  scanBbtDirectChildren,
  classifySetupFailure,
} from "./services/python-bridge";
import type {
  ErrorClassification,
  PythonResult,
} from "./services/python-bridge";
import { deferred } from "./services/deferred";
import { setPfIcon } from "./views/icons";
import {
  renderBadge,
  renderEmptyState,
  renderHoldToConfirm,
  renderInlineBanner,
  renderListItem,
  renderSectionHeader,
} from "./uikit/primitives";
import { orchestrateFromSync } from "./services/next-actions-bridge";
import { PaperForgeClient } from "./client";
import {
  clearTrace,
  dumpTrace,
  setTraceEnabled,
  traceConsoleError,
} from "./client/trace";
import {
  PaperForgeConfirmModal,
  PaperForgeIssueDraftModal,
  buildRedactedDraft,
  PaperForgeOrphanModal,
  checkOrphanState,
  type OrphanItem,
} from "./views/modals";
import {
  renderUpgradeAvailableBanner,
  renderStorageMigrationMaintenanceSection,
} from "./views/upgrade-modal";
import type { RuntimeStatus } from "./client";
import {
  legacyEmbeddingSecretIds,
  stripCredentialEnv,
} from "./services/secret-storage";
import { processProgressChunk } from "./services/progress-parser";
import type { ActionRequest } from "./client/action-contract";
import {
  applyPathConfigFromList,
  resolveVaultPaths,
} from "./services/runtime-paths";

export function renderActionableErrorCard(
  parent: HTMLElement,
  info: ActionableError,
  handlers?: {
    onAction?: (kind: string, targetTab?: string) => void;
  }
): HTMLElement {
  const card = parent.createDiv({
    cls: "pf-actionable-error-card",
    attr: { "data-pf-error-id": info.id },
  });
  const head = card.createDiv({ cls: "pf-actionable-error-head" });
  head.createEl("strong", { text: info.title });
  head.createEl("p", { text: info.summary });

  if (info.dataSafetyNote) {
    card.createDiv({
      cls: "pf-actionable-error-safety",
      text: info.dataSafetyNote,
    });
  }

  if (Array.isArray(info.actions) && info.actions.length > 0) {
    const actionsEl = card.createDiv({ cls: "pf-actionable-error-actions" });
    for (const act of info.actions) {
      const btn = actionsEl.createEl("button", {
        cls: `pf-set-btn${act.primary ? " mod-cta" : " is-ghost"}`,
        text: act.label,
        attr: { type: "button", "data-pf-action-kind": act.kind },
      });
      btn.addEventListener("click", () => {
        handlers?.onAction?.(act.kind, act.targetTab);
      });
    }
  }

  if (info.rawDetail) {
    const details = card.createEl("details", {
      cls: "pf-actionable-error-raw",
    });
    details.createEl("summary", { text: "查看脱敏技术详情" });
    details.createEl("pre", { text: info.rawDetail });
  }
  return card;
}

type ProofBadgeStatus = "pass" | "fail" | "unknown" | "skipped";

function normalizeProofBadgeStatus(raw: unknown): ProofBadgeStatus {
  const v = String(raw ?? "").toLowerCase();
  if (v === "pass" || v === "ok" || v === "verified") return "pass";
  if (v === "fail" || v === "error" || v === "not_working") return "fail";
  if (v === "skipped") return "skipped";
  return "unknown";
}

function proofBadgeLabel(status: ProofBadgeStatus): string {
  switch (status) {
    case "pass":
      return "通过";
    case "fail":
      return "未通过";
    case "skipped":
      return "未实测";
    default:
      return "未知";
  }
}

export function renderWebVpnProofCard(
  parent: HTMLElement,
  rawProof: unknown
): HTMLElement {
  const card = parent.createDiv({
    cls: "pf-webvpn-proof-card",
    attr: { "data-pf-testid": "webvpn-proof-card" },
  });
  const root =
    rawProof && typeof rawProof === "object"
      ? (rawProof as Record<string, unknown>)
      : {};
  const proof =
    root.verification_proof && typeof root.verification_proof === "object"
      ? (root.verification_proof as Record<string, unknown>)
      : root;

  const l1 = (proof.layer1_ticket ?? {}) as Record<string, unknown>;
  const l2 = (proof.layer2_gateway ?? {}) as Record<string, unknown>;
  const l3 = (proof.layer3_publisher ?? {}) as Record<string, unknown>;
  const verdict = (proof.honest_verdict ?? {}) as Record<string, unknown>;

  const layersEl = card.createDiv({ cls: "pf-webvpn-proof-layers" });
  const layerDefs: Array<{
    key: string;
    title: string;
    data: Record<string, unknown>;
    fallback: string;
  }> = [
    {
      key: "layer1",
      title: "第 1 层 · 本地票据",
      data: l1,
      fallback: "尚未检测本地登录态票据。",
    },
    {
      key: "layer2",
      title: "第 2 层 · 网关实测",
      data: l2,
      fallback: "未执行网关实时连通检查。",
    },
    {
      key: "layer3",
      title: "第 3 层 · 出版商与风控",
      data: l3,
      fallback: "暂无近期出版商拦截或风控记录。",
    },
  ];

  for (const def of layerDefs) {
    const status = normalizeProofBadgeStatus(def.data.status);
    const layerEl = layersEl.createDiv({
      cls: "pf-webvpn-proof-layer",
      attr: { "data-pf-proof-layer": def.key, "data-pf-proof-status": status },
    });
    const head = layerEl.createDiv();
    head.createEl("strong", { text: def.title });
    head.createEl("span", {
      cls: `pf-webvpn-proof-badge is-${status}`,
      text: proofBadgeLabel(status),
    });
    layerEl.createEl("p", {
      text: String(def.data.detail_zh ?? def.data.detail ?? def.fallback),
    });
  }

  const level = String(verdict.level ?? "untested").toLowerCase();
  const verdictBadgeStatus: ProofBadgeStatus =
    level === "verified"
      ? "pass"
      : level === "not_working"
        ? "fail"
        : "unknown";
  const levelTextMap: Record<string, string> = {
    verified: "通道已实测生效",
    partial: "结论：还差一步（点击上方按钮实测）",
    not_working: "当前通道未生效",
    untested: "尚未完成实测",
  };
  const verdictEl = card.createDiv({
    cls: "pf-webvpn-proof-verdict",
    attr: { "data-pf-verdict-level": level },
  });
  const verdictHead = verdictEl.createDiv();
  verdictHead.createEl("span", {
    cls: `pf-webvpn-proof-badge is-${verdictBadgeStatus}`,
    text: levelTextMap[level] ?? "待核验",
  });
  const headline = String(
    verdict.headline_zh ?? verdict.headline ?? levelTextMap[level] ?? ""
  ).trim();
  if (headline) {
    verdictHead.createEl("strong", { text: ` ${headline}` });
  }
  const explanation = String(
    verdict.explanation_zh ?? verdict.summary_zh ?? verdict.explanation ?? ""
  ).trim();
  if (explanation) {
    verdictEl.createEl("p", { text: explanation });
  }
  const nextAction = String(
    verdict.next_action_zh ?? verdict.next_action ?? ""
  ).trim();
  if (nextAction) {
    verdictEl.createEl("p", { text: `建议下一步：${nextAction}` });
  }

  return card;
}

const FETCH_IDENTITIES: ReadonlyArray<{
  id: "campus_direct" | "webvpn" | "oa_only" | "manual";
  label: string;
  desc: string;
}> = [
  {
    id: "campus_direct",
    label: "在校校园网直连",
    desc: "直连学校订阅权限与开放获取资源",
  },
  {
    id: "webvpn",
    label: "校外走学校 WebVPN",
    desc: "登录后通过学校网关尝试拉取订阅全文",
  },
  {
    id: "oa_only",
    label: "海外 / 无校内权限（仅开放获取）",
    desc: "仅自动下载合法开放获取 (OA) 版本",
  },
  {
    id: "manual",
    label: "暂不自动下载，手动拖 PDF",
    desc: "状态为「无 PDF」的文献由你自行拖入",
  },
];

// ── Interface ──

/** Display names for the agent platforms Python offers. */
const AGENT_PLATFORM_LABELS: Record<string, string> = {
  opencode: "OpenCode",
  claude: "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  windsurf: "Windsurf",
  github_copilot: "GitHub Copilot",
  gemini: "Gemini CLI",
  kilo: "Kilo Code",
  pi: "Pi Agent",
  omp: "Oh My Pi",
  crush: "Crush",
  kimi: "Kimi CLI",
  cline: "Cline",
  augment: "Augment",
  trae: "Trae",
};

/** Skill deployment directories per agent platform (fallback: .agents/skills). */
const AGENT_PLATFORM_SKILL_DIRS: Record<string, string> = {
  opencode: ".opencode/skills",
  claude: ".claude/skills",
  codex: ".codex/skills",
  cursor: ".cursor/skills",
  windsurf: ".windsurf/skills",
  github_copilot: ".github/skills",
  gemini: ".gemini/skills",
  cline: ".cline/skills",
  kilo: ".kilocode/skills",
  kimi: ".kimi/skills",
  augment: ".augment/skills",
  trae: ".trae/skills",
  pi: ".agents/skills",
  omp: ".agents/skills",
  crush: ".agents/skills",
};

/** #15: search must reach the config a user names (「向量」「Embedding」「Python」),
 *  not only the words printed on a row; navigation must persist exactly the
 *  destinations it can restore (one whitelist, one rule). */
const CC_MODULE_SEARCH_ALIASES: Record<string, string> = {
  installation:
    "foundation runtime python core engine environment 环境 安装 更新 基础 引擎 python 运行时",
  library:
    "library zotero bbt pdf sync exports import 文献 文献库 同步 路径 zotero",
  ocr: "paddle paddleocr ocr fulltext parse parsing 解析 扫描 全文 文档",
  memory:
    "memory retrieval smart vector embedding embeddings sqlite semantic search api 向量 检索 语义 智能检索 硅基",
  agent:
    "agent agents mcp skill skills claude codex opencode cursor ai assistant 技能 助手",
};
const CC_NAV_DESTINATIONS: string[] = [
  "overview",
  "zotero",
  "ocr_embed",
  "reading_trans",
  "fetch",
  "kernel_storage",
  "module-detail",
  "storage",
  "appearance",
  "help",
];
const CC_NAV_MODULES: string[] = [
  "installation",
  "library",
  "ocr",
  "memory",
  "agent",
];
/** #15: the Modules tab opens at this module when nothing else is chosen —
 *  one default, shared by the tab handler and the detail renderer. */
const CC_DEFAULT_DETAIL_MODULE = "installation";

interface ISettingPlugin {
  settings: PaperForgeSettings;
  saveSettings(): Promise<void>;
  loadSettings(): Promise<void>;
  manifest: { version: string };
  [key: string]: any;
}

export class PaperForgeSettingTab extends PluginSettingTab {
  plugin: ISettingPlugin;
  private _saveTimeout: ReturnType<typeof setTimeout> | null = null;
  private _pfConfig: Record<string, string> | null = null;
  private _lastSyncTime: string | null = null;
  private _memoryStatusText: string | null = null;
  private _storageForceRefreshOnce = false;
  private _storageActiveOp: { label: string; startedAt: number } | null = null;
  private _storageExplorerHandle: StorageExplorerHandle | null = null;
  private _embedStatusText: string | null = null;
  private _skillsCollapsed: Record<string, boolean> = { user: true };
  private _refreshPending = false;
  activeTab = "overview";
  private _zoteroDetectData: ZoteroDetectDto | null = null;
  private _zoteroDetectBusy = false;
  private _zoteroDetectRan = false;
  private _zoteroDetectError: string | null = null;
  /** All sync entry points wait for a verified config readback, even if Settings closes. */
  private _libraryConfigDraftDirty = false;
  get hasUnappliedLibraryChanges(): boolean {
    return this._libraryConfigDraftDirty;
  }
  private _setupExpressMode = true;
  private _setupExpressAiOpen = false;
  private _setupExpressAiTab: "ocr" | "embed" | "easyscholar" = "ocr";
  private _expressCustomMode = false;
  private _expressFetchedModels: string[] = [];
  private _expressAiDraftKeys: {
    ocr: string;
    embed: string;
    easyscholar: string;
  } = {
    ocr: "",
    embed: "",
    easyscholar: "",
  };
  private _showPostSetupLanding = false;
  private _v21CleanupFns: Array<() => void> = [];
  private _detectedFolderCollisionMsg: string | null = null;
  private _nativeEngineDownloading = false;
  private _setupPhase:
    | "idle"
    | "daemon_updating"
    | "installing_engine"
    | "configuring"
    | "syncing" = "idle";
  private _setupProxyUrl = "";
  /** Cached capability probe envelopes, keyed by module name. */
  private _capabilityState: Record<string, ProbeEnvelope> | null = null;
  /** #85: Last Known State — preserved across probe runs, never cleared on stale/fail. */
  private _lastKnownState: Map<string, LastKnownState> = new Map();
  /** #85: Navigation memory — persisted across reopen. */
  private _navMemory: { destination: string; module?: string } = {
    destination: "overview",
  };
  /** #85: True only for the first display() call — guards _restoreNavMemory. */
  private _initialDisplay: boolean = true;
  /** Tracks which modules are currently being probed. */
  private _probing: Set<string> = new Set();
  private _lastOrphanCount: number = 0;
  private _pendingOrphans: { key: string; title?: string }[] = [];
  private _upgradePlanRequestedThisSession: boolean = false;
  private _storageFullPlanLoading: boolean = false;
  /** Modules that have already been auto-probed (prevents endless re-probe). */
  private _attemptedProbes: Set<string> = new Set();
  /** Cached modules past TTL waiting for silent background revalidation (never flashed to Checking). */
  private _staleModulesNeedingSilentRefresh: Set<string> = new Set();
  private _overviewAutoProbedThisSession = false;
  private _overviewAutoProbeAttempts = 0;
  private _silentRevalidating = false;
  /** Optional modules whose detail page re-probed once this session, so a
   *  persisted last-known envelope (e.g. "API Key: Entered" for a key since
   *  deleted) never stands in for the live state after a restart. */
  private _detailProbedThisSession: Set<string> = new Set();
  /** Currently active sub-view within the Setup tab. */
  _setupView: "overview" | "module-detail" = "overview";
  /** #87: Setup Journey current stage (1-4). */
  _setupStage = 1;
  /** The next runtime action rebuilds the environment instead of reusing it. */
  private _setupReinstallRequested = false;
  /** #87: Selected optional capabilities. */
  _setupOptionals: Record<string, boolean> = {
    ocr: false,
    memory: false,
    agent: false,
  };
  private _setupOperation: "idle" | "running" | "failed" = "idle";
  private _setupFeedback: string | null = null;
  /** Raw failure reason for the last install attempt (null when none). */
  private _setupFailureDetail: string | null = null;
  /** #257: last classified install failure, surfaced in the diagnostic. */
  private _lastSetupFailure: {
    category: string;
    reason: string;
    at: string;
  } | null = null;
  /** #257: bootstrap/setup stage breadcrumbs for the diagnostic (capped). */
  private _setupStageLog: string[] = [];
  /** Completion state before an explicitly entered journey (see _goHome). */
  private _setupCompleteBeforeJourney: boolean | null = null;
  /** RC UX Seam P1: user chose "Later" — pure session flag; reset on hide(). */
  private _setupJourneyDismissedForSession = false;
  /** True after an explicit user/action request opened the setup journey. */
  private _setupJourneyExplicitlyOpened = false;
  /** Currently selected module in the detail view. */
  _selectedDetailModule: string = "";
  /** Focus target id after re-render. */
  _focusTargetId: string | null = null;
  private _runtimeStatus: RuntimeStatus | null = null;
  private _runtimeStatusError: string | null = null;
  private _runtimeStatusVersion: string | null = null;
  private _runtimeStatusLoading = false;
  /** Only the currently visible card owns the poller. */
  private _localEmbedPollTimer: ReturnType<typeof setInterval> | null = null;
  /** Last known status per provider/model, so a redraw keeps the last
   *  confirmed state instead of flashing "checking". */
  private _localEmbedStatusCache = new Map<string, LocalEmbedStatusDto>();
  /** In-place repaint hook used on job transitions (no settings rebuild). */
  private _localEmbedRefresh: (() => void) | null = null;
  private _runtimeStatusWatchdog: ReturnType<typeof setTimeout> | null = null;
  private _liveActivityTimer: ReturnType<typeof setInterval> | null = null;
  /** Bumped per local-embedding card render; older cards' replies are stale. */
  private _localEmbedCardGen = 0;
  private _lastRenderedMemorySig = "";
  private _liveElapsedEl: HTMLElement | null = null;
  private _liveElapsedStartedAt: number | null = null;
  /** Step id the guided library flow keeps expanded after an explicit edit. */
  private _setupOpenStep: string | null = null;
  /** True while a library sync or memory build is in flight. */
  _libraryRunning: boolean = false;
  private _displayInProgress: boolean = false;
  private _refreshGeneration: number = 0;
  private _isOpen: boolean = false;
  private _readModelsDirty: boolean = false;
  private _lastPersistedCapJson: string | null = null;
  private _quickFilterQuery: string = "";
  private _lastRenderedTab: string = "overview";
  private _shellCache: {
    containerEl: HTMLElement;
    lang: string;
    version: string;
    topbarHost: HTMLElement;
    bannersHost: HTMLElement;
    contentHost: HTMLElement;
    tabButtons: HTMLButtonElement[];
    quickInput: HTMLInputElement | null;
    bannerSig: string;
    tabPanels: Map<string, { el: HTMLElement; sig: string }>;
  } | null = null;
  private _invalidateSettingsCache(): void {
    this._shellCache = null;
  }
  _detailReturn: { tab: string; selector: string } | null = null;
  private _agentPresenceCache: AgentPresenceSnapshotDto | null = null;
  private _agentPresenceProbedThisSession = false;
  private _agentPresenceWsRef: unknown = null;
  private _ocrUpgradesCheckedThisOpen = false;
  private _ocrConflictAutoRefreshedThisOpen = false;
  private _ocrProgressRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private _lastOcrProgressRefreshAt = 0;
  private _backgroundReadModelsTimer: ReturnType<typeof setTimeout> | null =
    null;
  private _ocrQuarantineOpen = false;
  private _configMigrationRequired = false;
  private _configMigrating = false;
  private _autoConfigMigrateAttempted = false;
  private _kernelStateCache: KernelStateDto | null = null;
  private _expressKernelProbed = false;
  private _displayScheduled = false;
  private _displayScheduleRaf: number | null = null;
  private _displayScheduleTimer: ReturnType<typeof setTimeout> | null = null;
  private _storageSnapshotCache: {
    data: Record<string, unknown>;
    ts: number;
  } | null = null;
  private _storageSnapshotInflight: Promise<Record<string, unknown>> | null =
    null;
  private _realProbedModules = new Set<string>();

  /** #86: Five operational modules in display order with user-facing names. */
  private _getOverviewModules(): { id: string; label: string }[] {
    if (process.env.PF_INCLUDE_GALLERY === "0") return [];
    return [
      { id: "installation", label: t("cc_module_foundation") || "Foundation" },
      { id: "library", label: t("cc_module_library") || "Library" },
      { id: "ocr", label: t("cc_module_ocr") || "OCR" },
      { id: "memory", label: t("cc_module_memory") || "Smart Retrieval" },
      { id: "agent", label: t("cc_module_agent") || "Agent Integration" },
    ];
  }

  private _getUserModuleName(mod: string): string {
    const key =
      "cc_module_" +
      (mod === "installation"
        ? "foundation"
        : mod === "memory"
          ? "memory"
          : mod);
    return t(key) || mod.charAt(0).toUpperCase() + mod.slice(1);
  }

  constructor(app: App, plugin: ISettingPlugin) {
    super(app, plugin as any);
    this.plugin = plugin;
  }

  /** Reload path config — #142/C0: display mirrors hydrated from Python by
   * main.ts; the plugin never parses paperforge.json. */
  _refreshPfConfig() {
    const s = this.plugin.settings;
    this._pfConfig = {
      system_dir: s.system_dir || "System",
      resources_dir: s.resources_dir || "Resources",
      literature_dir: s.literature_dir || "Literature",
      base_dir: s.base_dir || "Bases",
      skill_dir: String(s.skill_dir || ".agents/skills"),
      zotero_data_dir: s.zotero_data_dir || "",
    };
  }

  /** Resolve a human-readable paper title from the cached Base table snapshot,
   *  falling back to the raw key only if no title is available. */
  private _resolvePaperTitle(key: string): string {
    const k = String(key || "").trim();
    if (!k) return k;
    const host = this.plugin as unknown as {
      getBaseSnapshotCache?: () => {
        rows?: Record<
          string,
          { title?: string; zotero_key?: string; citekey?: string }
        >;
      } | null;
      _baseSnapshotCache?: {
        rows?: Record<
          string,
          { title?: string; zotero_key?: string; citekey?: string }
        >;
      } | null;
    };
    const snap = host?.getBaseSnapshotCache?.() ?? host?._baseSnapshotCache;
    const rows = snap?.rows;
    if (!rows) return k;
    const direct = rows[k];
    if (direct?.title?.trim()) return direct.title.trim();
    const lower = k.toLowerCase();
    for (const row of Object.values(rows)) {
      if (
        (row.zotero_key && row.zotero_key.toLowerCase() === lower) ||
        (row.citekey && row.citekey.toLowerCase() === lower)
      ) {
        if (row.title?.trim()) return row.title.trim();
      }
    }
    return k;
  }

  /** ONE way home from anywhere in the tab: clear the detail selection,
   *  leave the setup journey for this session, and re-render the Control
   *  Center.  Without this, leaving a deep wizard stage meant clicking
   *  "back" once per stage (#87 UX). */
  _goHome(): void {
    if (this._setupOperation === "running") return;
    const prevMod = this._selectedDetailModule;
    const prevReturn = this._detailReturn;
    this.activeTab = prevReturn ? prevReturn.tab : "overview";
    this._selectedDetailModule = "";
    this._detailReturn = null;
    this._focusTargetId = prevReturn
      ? prevReturn.selector
      : prevMod
        ? `.pf-open-module-btn[data-module="${prevMod}"]`
        : null;
    this._setupStage = 1;
    this._setupOperation = "idle";
    this._setupFeedback = null;
    this._setupFailureDetail = null;
    this._setupJourneyDismissedForSession = true;
    this._setupJourneyExplicitlyOpened = false;
    // Leaving a REINSTALL of an already-configured install must not leave the
    // vault marked unfinished — otherwise the wizard blocks every later
    // Settings open for a machine that is fully working.
    if (this._setupCompleteBeforeJourney === true) {
      this.plugin.settings._setup_complete = true;
      void this.plugin.saveSettings();
    }
    this._setupCompleteBeforeJourney = null;
    this._persistNavMemory();
    this.display();
  }

  /** Progress events must not replace form controls or restart model polling. */
  refreshTaskProgress(): void {
    if (!this._isOpen || this._displayInProgress) return;
    const root = this.containerEl;
    const tasks: ActiveBackgroundTask[] =
      this.plugin.getActiveBackgroundTasks?.() ?? [];
    const card = root.querySelector<HTMLElement>(
      ".pf-asset-upgrade-card.is-running"
    );
    if (card) {
      const ocr = tasks.find((task) => task.kind === "ocr");
      updateAssetUpgradeProgress(
        card,
        ocr
          ? {
              current: ocr.current ?? 0,
              total: ocr.total ?? 0,
              key: ocr.key ?? "",
            }
          : this.plugin._ocrProgress
      );
    }
    for (const task of tasks) {
      const mod =
        task.kind === "ocr"
          ? "ocr"
          : task.kind === "embed" || task.kind === "index"
            ? "memory"
            : null;
      if (!mod) continue;
      const sentence = root.querySelector(
        `.pf-cc-nav-row[data-module="${mod}"] .pf-cc-card-sentence`
      );
      if (sentence)
        sentence.textContent =
          (task.phase || task.label) +
          (task.total && task.total > 0
            ? ` · ${task.current ?? 0}/${task.total}`
            : "");
    }
    if (this._setupPhase === "syncing") {
      root
        .querySelectorAll("[data-pf-sync-feedback]")
        .forEach((el) => (el.textContent = this._setupFeedback));
    }
    const summary = root.querySelector<HTMLElement>(".pf-cc-summary");
    const pipeline = root.querySelector<HTMLElement>(
      ".pf-express-pipeline-box"
    );
    const decision = summary?.dataset.pfDecision;
    const kind =
      decision === "vault_healing"
        ? "heal"
        : decision === "engine_updating"
          ? "runtime"
          : decision === "library_syncing"
            ? "sync"
            : pipeline
              ? this._setupPhase === "syncing" || this.plugin.isSyncing?.()
                ? "sync"
                : "runtime"
              : null;
    if (!kind) return;
    const live = this.plugin.getLiveTaskSummary?.(kind);
    if (!live) return;
    const scope = pipeline ?? summary;
    const label = scope?.querySelector(
      ".pf-cc-progress-meta span, .pf-express-pipeline-steps"
    );
    const fill = scope?.querySelector<HTMLElement>(".pf-runtime-stage-fill");
    const measured =
      live.total > 0 && live.current >= 0 && live.current <= live.total;
    if (label && live.phaseText) {
      label.textContent =
        live.phaseText +
        (measured ? ` · ${live.current}/${live.total}` : "") +
        (pipeline && live.startedAt
          ? ` · ${formatElapsedDuration(live.startedAt)}`
          : "");
    }
    if (fill) {
      fill.classList.toggle("is-indeterminate", !measured);
      fill.style.width = measured
        ? `${(100 * live.current) / live.total}%`
        : "";
    }
  }

  private _cancelScheduledDisplay(): void {
    this._displayScheduled = false;
    if (
      this._displayScheduleRaf !== null &&
      typeof cancelAnimationFrame === "function"
    ) {
      cancelAnimationFrame(this._displayScheduleRaf);
    }
    this._displayScheduleRaf = null;
    if (this._displayScheduleTimer !== null) {
      clearTimeout(this._displayScheduleTimer);
      this._displayScheduleTimer = null;
    }
  }

  /** Coalesce bursty async setup/probe/kernel callbacks into a single DOM paint per frame. */
  private _scheduleDisplay(): void {
    if (!this._isOpen) return;
    if (this.activeTab === "zotero" && this._setupOperation === "running") {
      if (this._patchV21ZoteroSyncStatusInPlace()) return;
    }
    if (this._displayScheduled) return;
    this._displayScheduled = true;
    const flush = () => {
      this._displayScheduled = false;
      this._displayScheduleRaf = null;
      this._displayScheduleTimer = null;
      if (!this._isOpen || this._displayInProgress) return;
      this.refreshIfOpen();
    };
    if (typeof requestAnimationFrame === "function") {
      this._displayScheduleRaf = requestAnimationFrame(flush);
    } else {
      this._displayScheduleTimer = setTimeout(flush, 16);
    }
  }

  /** Patch Tab 2 Zotero inline sync status in place during active sync without wiping the tab DOM. */
  private _patchV21ZoteroSyncStatusInPlace(): boolean {
    const root = this.containerEl;
    if (!root) return false;
    const slot = root.querySelector<HTMLElement>(
      '[data-pf-testid="v21-zotero-sync-status"]'
    );
    if (!slot) return false;
    const isZh = getActiveLang(this.app) === "zh";
    const text = this._setupFeedback || (isZh ? "正在同步…" : "Syncing…");
    slot.className = "pf-set-inline-status";
    slot.textContent = "";
    const dot = slot.ownerDocument.createElement("span");
    dot.className = "pf-set-dot is-idle";
    const label = slot.ownerDocument.createElement("span");
    label.textContent = text;
    slot.appendChild(dot);
    slot.appendChild(label);
    const saveBtn = root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="v21-zotero-save-sync"]'
    );
    const syncBtn = root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="v21-zotero-sync-now"]'
    );
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = isZh ? "同步中…" : "Syncing…";
    }
    if (syncBtn) syncBtn.disabled = true;
    return true;
  }

  /** Re-render only when Settings modal is actually open (0 CPU/DOM churn in background). */
  refreshIfOpen(): void {
    if (!this._isOpen || this._displayInProgress) return;
    const root = this.containerEl;
    const focused = root?.ownerDocument?.activeElement;
    if (
      (focused &&
        root.contains(focused) &&
        focused.matches("input, textarea, select, [contenteditable=true]")) ||
      Array.from(
        root?.querySelectorAll<HTMLInputElement>(
          'input[type="password"],input[autocomplete="new-password"]'
        ) ?? []
      ).some((input) => input.value) ||
      root?.querySelector(".pf-test-conn-status[aria-busy=true]")
    ) {
      this.refreshTaskProgress();
      return;
    }
    // Never blow away the Storage tab (VaultStateStore patches StorageExplorer in place).
    if (this.activeTab === "storage" || this.activeTab === "kernel_storage") {
      this.refreshTaskProgress();
      return;
    }
    if (this.activeTab === "zotero" && this._setupOperation === "running") {
      if (this._patchV21ZoteroSyncStatusInPlace()) {
        this.refreshTaskProgress();
        return;
      }
    }
    if (
      this.activeTab === "module-detail" &&
      this._selectedDetailModule === "memory"
    ) {
      const memEnv = this._capabilityState?.memory;
      const memSig = memEnv
        ? `${memEnv.user_state}|${memEnv.reason?.code ?? ""}|${memEnv.activity_state ?? ""}|${this.plugin?.settings?.vector_db_provider_type ?? ""}|${Boolean(this.plugin?.settings?.local_embedding_enabled)}`
        : "";
      if (
        memSig &&
        memSig === this._lastRenderedMemorySig &&
        root?.querySelector('[data-pf-testid="local-embed-card"]')
      ) {
        this.refreshLocalEmbedStatus?.();
        this.refreshTaskProgress();
        return;
      }
    }
    const scrollEl =
      root?.closest?.<HTMLElement>(".vertical-tab-content") ??
      root?.parentElement ??
      root;
    const savedScrollTop = scrollEl?.scrollTop ?? 0;
    this.display();
    if (scrollEl && savedScrollTop > 0) {
      scrollEl.scrollTop = savedScrollTop;
    }
  }

  display() {
    this._cancelScheduledDisplay();
    this._isOpen = true;
    this._displayInProgress = true;
    try {
      this._displayInner();
    } finally {
      this._displayInProgress = false;
    }
  }

  private _displayInner() {
    const wsPresence = (
      this.app as unknown as {
        workspace?: {
          on?: (ev: string, cb: (payload?: unknown) => void) => unknown;
        };
      }
    )?.workspace;
    try {
      if (!this._agentPresenceWsRef && typeof wsPresence?.on === "function") {
        this._agentPresenceWsRef = wsPresence.on(
          "paperforge:agent-presence-changed",
          (payload?: unknown) => {
            const next = (
              payload as { presence?: AgentPresenceSnapshotDto } | undefined
            )?.presence;
            if (next && typeof next === "object") {
              this._agentPresenceCache = normalizeAgentPresenceSnapshot(
                next,
                this._getVaultBasePath() || undefined
              );
            } else if (typeof this.plugin.getAgentPresence === "function") {
              const cached = this.plugin.getAgentPresence();
              if (cached) {
                this._agentPresenceCache = cached;
              }
            }
            if (
              this.activeTab === "overview" ||
              (this.activeTab === "module-detail" &&
                this._selectedDetailModule === "agent")
            )
              this.refreshIfOpen();
          }
        );
      }
      this._refreshAgentPresenceOnce();
    } catch {
      // Cold-relaunch guard: presence listener must never block Settings render.
    }
    try {
      if (
        !this._ocrUpgradesCheckedThisOpen &&
        typeof this.plugin?.checkAndMaybeAutoUpgradeOcr === "function"
      ) {
        this._ocrUpgradesCheckedThisOpen = true;
        void this.plugin.checkAndMaybeAutoUpgradeOcr({ autoStart: true });
      }
    } catch {
      // Cold-relaunch guard: background OCR check must never block render.
    }
    if (this.plugin?.settings?.language) {
      setLanguage(this.app, this.plugin.settings.language);
    }
    if (this._readModelsDirty) {
      this._readModelsDirty = false;
      this._overviewAutoProbedThisSession = false;
      this._overviewAutoProbeAttempts = 0;
    }
    const { containerEl } = this;
    const preserveScroll = this._lastRenderedTab === this.activeTab;
    const prevScrollTop = preserveScroll
      ? containerEl.scrollTop || containerEl.parentElement?.scrollTop || 0
      : 0;
    this._lastRenderedTab = this.activeTab;
    this._runV21Cleanups();
    containerEl.classList?.add("pf-settings-shell", "pf-settings-scope");
    if (!this.plugin?.settings) {
      this._invalidateSettingsCache();
      containerEl.empty();
      const isZhBoot = getActiveLang(this.app) === "zh";
      const bootBar = containerEl.createDiv({
        cls: "pf-set-topbar pf-cc-topbar",
        attr: { "data-pf-testid": "v21-settings-topbar" },
      });
      const brand = bootBar.createDiv({
        cls: "pf-set-brand pf-cc-topbar-left",
      });
      brand.createSpan({ cls: "pf-set-brand-name", text: "PaperForge" });
      brand.createSpan({
        cls: "pf-set-brand-ver",
        text: `v${this.plugin?.manifest?.version ?? "1.0.0"}`,
      });
      containerEl.createEl("p", {
        cls: "pf-set-note",
        text: isZhBoot ? "正在初始化设置…" : "Initializing settings…",
      });
      return;
    }
    try {
      this._refreshPfConfig();
      if (this._initialDisplay) {
        this._restoreNavMemory();
        this._initialDisplay = false;
        this._hydrateAllCredentialFlags();
      }
      this._initCapabilityState();
    } catch {
      // Cold-relaunch guard: stale storage/config must not abort Settings mount.
    }

    // #87: Show Setup Journey on first open (never reverse once complete)
    // #87: Only show Setup Journey for first-time users (explicitly false).
    // Existing installations (undefined) skip the journey.
    // RC UX Seam P1: "Later" sets a pure session flag so the Overview is
    // reachable even while _setup_complete stays false — but the flag is
    // reset when Settings closes, so reopening resumes the Journey at the
    // exact stage the user left.
    const legacyVaultBypass =
      !this._setupJourneyExplicitlyOpened &&
      !this._setupReinstallRequested &&
      this._isLegacyVaultPresent() &&
      (this.plugin.settings._setup_journey_started !== true ||
        this._configMigrationRequired ||
        this._pluginNeedsConfigMigration());
    if (
      (this.plugin.settings._setup_complete === false ||
        this._setupJourneyExplicitlyOpened) &&
      !this._setupJourneyDismissedForSession &&
      !legacyVaultBypass
    ) {
      this._invalidateSettingsCache();
      containerEl.empty();
      this._renderSetupJourney(containerEl);
      return;
    }
    if (this.activeTab === "help" && !this._attemptedProbes.has("help")) {
      this._attemptedProbes.add("help");
      this._probeModule("help");
    }

    const warnings = this.plugin.settings._migration_warnings;
    const warningsSig = Array.isArray(warnings) ? warnings.join(",") : "";

    const pfHost = this.plugin as unknown as {
      getPendingReleaseNotesVersion?: () => string | null;
      openReleaseNotesModal?: () => void;
    };
    const isZh = getActiveLang(this.app) === "zh";
    const activeV21Tab = mapLegacyTabToV21Tab(
      this.activeTab,
      this._selectedDetailModule
    );
    const v21Host: V21SettingsHost = {
      isZh,
      version: this.plugin.manifest?.version ?? "1.0.0",
      settings: this.plugin.settings,
      getClient: () => {
        try {
          return this.getClient();
        } catch {
          return null;
        }
      },
      saveSettings: async () => {
        this._invalidateSettingsCache();
        await this.plugin.saveSettings();
        const ws = this.app?.workspace as unknown as {
          trigger?: (name: string, payload?: unknown) => void;
        };
        try {
          ws?.trigger?.("paperforge:config-changed", { source: "settings" });
        } catch {
          // Non-fatal
        }
      },
      refresh: () => {
        this._invalidateSettingsCache();
        this.display();
      },
      setActiveTab: (tabId: V21SettingsTabId) => {
        this._detailReturn = null;
        this.activeTab = tabId;
        this._persistNavMemory();
        this.display();
      },
      getCachedCollections: () => {
        const cols = this._zoteroDetectData?.collections ?? [];
        return cols.map((c) => {
          const rec = c as {
            key?: string;
            name?: string;
            path?: string;
            item_count?: number;
            paper_count?: number;
            count?: number;
            top_level?: boolean;
          };
          const name = String(c.name ?? "");
          const count = rec.item_count ?? rec.paper_count ?? rec.count;
          return {
            key: String(rec.key ?? name),
            name,
            path: rec.path || name,
            item_count: count,
            count,
            top_level: rec.top_level,
          };
        });
      },
      getInboxState: () =>
        (
          this.plugin as unknown as {
            getBaseSnapshotCache?: () => {
              inbox_state?:
                | import("./client/paperforge-client").InboxEngineStateDto
                | null;
            } | null;
          }
        )?.getBaseSnapshotCache?.()?.inbox_state ?? null,
      rescanZotero: () => {
        this._maybeAutoDetectZotero(true);
      },
      pickFolder: (anchor) => this._pickFolderPath(anchor),
      applyLibraryAndSync: () => {
        this._applyLibraryConfiguration({
          autoCompleteOnSuccess: true,
          stayInPlace: true,
          allowBlankAsAll: true,
          stayInV21Tab: true,
        });
      },
      runManualSync: () => {
        const vp = this._getVaultBasePath();
        const uninitializedOnDisk =
          Boolean(vp) &&
          fs.existsSync(vp) &&
          !fs.existsSync(path.join(vp, "paperforge.json"));
        if (uninitializedOnDisk) {
          this._applyLibraryConfiguration({
            autoCompleteOnSuccess: true,
            stayInPlace: true,
            allowBlankAsAll: true,
            stayInV21Tab: true,
          });
          return;
        }
        this._runManualSync();
      },
      authSetSecret: (kind, value) => this._authSetSecret(kind, value),
      authDeleteSecret: (kind) => this._authDeleteSecret(kind),
      registerCleanup: (fn) => {
        this._v21CleanupFns.push(fn);
      },
      renderOverviewBody: (el) => this._renderOverviewTab(el),
      renderAppearanceBody: (el) => this._renderAppearanceTab(el),
      renderStorageBody: (el) => this._renderStorageTab(el, true),
      renderVaultHealthBody: (el) => {
        const pluginAny = this.plugin as unknown as {
          getVaultHealth?: () =>
            | import("./client/paperforge-client").VaultHealthScanDto
            | null;
          setVaultHealthCache?: (
            r: import("./client/paperforge-client").VaultHealthScanDto | null
          ) => void;
          getVaultHealthError?: () => {
            code?: string;
            message: string;
          } | null;
          refreshVaultHealth?: (opts?: {
            mode?: "fast" | "deep";
          }) => Promise<
            import("./client/paperforge-client").VaultHealthScanDto | null
          >;
          getClient?: () => import("./client/paperforge-client").PaperForgeClient;
        };
        const panel = renderVaultHealthPanel(el, {
          isZh: v21Host.isZh,
          getCachedHealth: () => pluginAny.getVaultHealth?.() ?? null,
          updateCachedHealth: (next) => {
            pluginAny.setVaultHealthCache?.(next);
          },
          getLastError: () =>
            pluginAny.getVaultHealthError?.() ??
            pluginAny.getClient?.()?.getLastVaultHealthError?.() ??
            null,
          scanHealth: (mode) =>
            pluginAny.refreshVaultHealth?.({ mode }) ?? Promise.resolve(null),
          applyHealth: (opts) =>
            pluginAny.getClient?.()?.vaultHealthApply(opts) ??
            Promise.resolve(null),
          dismissFinding: (fid, scope) =>
            pluginAny.getClient?.()?.vaultHealthDismiss(fid, scope) ??
            Promise.resolve(false),
          getHistory: (limit) =>
            pluginAny.getClient?.()?.vaultHealthHistory(limit) ??
            Promise.resolve([]),
          restoreTrashBatch: async (groupId: string) => {
            const cli = pluginAny.getClient?.();
            if (!cli || typeof cli.storageOpStart !== "function") {
              return {
                ok: false,
                error: v21Host.isZh
                  ? "当前后台服务不支持直接还原"
                  : "Direct restore unavailable",
              };
            }
            try {
              const res = await cli.storageOpStart({
                op: "trash_restore",
                groupId,
              });
              if (res?.ok === false) {
                const errText =
                  typeof res.error === "string"
                    ? res.error
                    : v21Host.isZh
                      ? "还原未完成"
                      : "Restore did not complete";
                return { ok: false, error: errText };
              }
              return { ok: true };
            } catch (err) {
              return {
                ok: false,
                error:
                  err instanceof Error
                    ? err.message
                    : String(err ?? "Restore failed"),
              };
            }
          },
          onAfterApply: () => {
            // Avoid full `this.display()` teardown; StorageExplorer updates live via `storage.updated` push.
            pluginAny
              .getClient?.()
              ?.invalidateTags?.(["storage", "library", "ocr"]);
          },
          onOpenConflicts: () => {
            this.activeTab = "ocr_embed";
            this.display();
          },
          onOpenUpgrade: () => {
            v21Host.openUpgradeModal?.();
          },
          notify: (msg) => pfNotify(this, msg),
        });
        if (!pluginAny.getVaultHealth?.()) {
          void panel.refresh("fast");
        }
      },
      renderHelpBody: (el) => this._renderHelpTab(el, { embedded: true }),
      copyDiagnostic: () => {
        this._buildAndCopyDiagnostic(this.containerEl);
      },
      optimizeObsidianIgnore: async (patterns: readonly string[]) => {
        try {
          const v = this.app?.vault as unknown as {
            configDir?: string;
            adapter?: {
              read?: (p: string) => Promise<string>;
              write?: (p: string, d: string) => Promise<void>;
              exists?: (p: string) => Promise<boolean>;
              getBasePath?: () => string;
            };
          };
          const rel = `${v?.configDir || ".obsidian"}/app.json`;
          let raw = "{}";
          if (typeof v?.adapter?.read === "function") {
            const exists =
              typeof v.adapter.exists === "function"
                ? await v.adapter.exists(rel).catch(() => false)
                : true;
            if (exists) raw = await v.adapter.read(rel).catch(() => "{}");
          } else {
            const base = v?.adapter?.getBasePath?.();
            if (!base) {
              return {
                ok: false,
                added: 0,
                total: 0,
                error: "vault path unavailable",
              };
            }
            const full = path.join(base, rel);
            if (fs.existsSync(full)) raw = fs.readFileSync(full, "utf8");
          }
          const json =
            raw.trim() && JSON.parse(raw) && typeof JSON.parse(raw) === "object"
              ? (JSON.parse(raw) as Record<string, unknown>)
              : {};
          const cur = Array.isArray(json.userIgnoreFilters)
            ? json.userIgnoreFilters.filter(
                (x): x is string => typeof x === "string"
              )
            : [];
          const set = new Set(cur);
          let added = 0;
          for (const pat of patterns) {
            if (!set.has(pat)) {
              cur.push(pat);
              set.add(pat);
              added += 1;
            }
          }
          json.userIgnoreFilters = cur;
          const out = JSON.stringify(json, null, 2);
          if (typeof v?.adapter?.write === "function") {
            await v.adapter.write(rel, out);
          } else {
            const full = path.join(v!.adapter!.getBasePath!(), rel);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, out, "utf8");
          }
          return {
            ok: true,
            added,
            total: patterns.filter((p) => set.has(p)).length,
          };
        } catch (err) {
          return {
            ok: false,
            added: 0,
            total: 0,
            error: formatHumanError(err),
          };
        }
      },
      rebuildVectorIndex: async () => {
        try {
          const cli = this.getClient();
          if (cli && typeof cli.nativeEmbedIndex === "function") {
            const res = await cli.nativeEmbedIndex({ force: true } as never);
            if (res) {
              return {
                ok: true,
                message: isZh ? "索引已重建" : "Index rebuilt",
              };
            }
          }
          if (typeof this.plugin.runMemoryBuild === "function") {
            await this.plugin.runMemoryBuild();
            return {
              ok: true,
              message: isZh ? "索引重建已启动" : "Index rebuild started",
            };
          }
          return {
            ok: false,
            message: isZh ? "索引接口暂不可用" : "Index engine unavailable",
          };
        } catch (err) {
          return {
            ok: false,
            message: formatHumanError(err),
          };
        }
      },
      openUpgradeModal: () => {
        this._openVeteranUpgradeModal();
      },
      hasPendingUpgrade: () => this._isVeteranUpgradePending(),
      getAgentPlatformChoices: () => {
        const raw = (
          this.plugin as unknown as { agentPlatformChoices?: string[] }
        )?.agentPlatformChoices;
        return Array.isArray(raw) && raw.length > 0
          ? raw
          : Object.keys(AGENT_PLATFORM_LABELS);
      },
      getAgentPresenceLabel: () => {
        const presence = this._getEffectiveAgentPresence();
        const label = this._getAgentPresenceSentence(presence);
        const tone =
          presence.state === "connected" || presence.state === "ready"
            ? "ok"
            : presence.state === "configured_idle"
              ? "idle"
              : "warn";
        return { label, tone };
      },
      getAgentPresenceSnapshot: () => this._getEffectiveAgentPresence(),
      installCompanionBinary: (id) =>
        ensureCompanionBinaryById(id, {
          forceCheck: true,
          fetchChecksumBuffer:
            typeof requestUrl === "function"
              ? createObsidianRequestFetcher(requestUrl, MAX_CHECKSUMS_BYTES)
              : undefined,
        }),
      getKernelState: () => this._kernelStateCache,
      setKernelState: (next) => {
        const prevReady =
          this._kernelStateCache?.engine_capabilities?.daemon?.available ===
          true;
        const prevDaemonVer =
          this._kernelStateCache?.engine_capabilities?.daemon?.version || "";
        this._kernelStateCache = next;
        const nextDaemonVer = next?.engine_capabilities?.daemon?.version || "";
        if (next?.engine_capabilities?.daemon?.available === true) {
          const changed = this._syncEnvelopesFromKernelState(next);
          if (
            (changed || !prevReady || prevDaemonVer !== nextDaemonVer) &&
            this.activeTab === "overview" &&
            this._isOpen
          ) {
            this._scheduleDisplay();
          }
        }
      },
      formatConnectionError: (raw, kind) =>
        formatProviderConnectionError(raw, kind, isZh),
      isConfigMigrationRequired: () =>
        this._configMigrationRequired || this._pluginNeedsConfigMigration(),
      isVaultInitialized: () => {
        const vp = this._getVaultBasePath();
        if (!vp || !fs.existsSync(vp)) return true;
        return fs.existsSync(path.join(vp, "paperforge.json"));
      },
      getLibrarySyncState: () => ({
        operation: this._setupOperation,
        phase: this._setupPhase,
        feedback: this._setupFeedback,
        detail: this._setupFailureDetail,
      }),
      getCachedCollectionsDir: () => this._zoteroDetectData?.zotero_dir || "",
      mountFetchIntro: (el) => this._mountFetchIntro(el),
      mountFetchIdentityAndDetect: (el, sync) =>
        this._mountFetchIdentityAndDetect(el, sync),
      mountFetchVerifyButton: (actionsEl, proofHost) =>
        this._mountFetchVerifyButton(actionsEl, proofHost),
      recordDetectedCollections: (zoteroDir, cols) => {
        const prevTotal = this._zoteroDetectData?.total_papers ?? 0;
        const sumCols = cols.reduce(
          (acc, c) => acc + (Number(c.item_count ?? c.count ?? 0) || 0),
          0
        );
        this._zoteroDetectRan = true;
        this._zoteroDetectBusy = false;
        this._zoteroDetectError = null;
        this._zoteroDetectData = {
          found: true,
          zotero_dir:
            zoteroDir ||
            this._zoteroDetectData?.zotero_dir ||
            this.plugin.settings.zotero_data_dir ||
            "",
          total_papers: Math.max(prevTotal, sumCols),
          collections: cols.map((c) => {
            const cnt = Number(c.item_count ?? c.count ?? 0) || 0;
            return {
              key: c.key,
              name: c.name,
              path: c.path || c.name,
              item_count: cnt,
              direct_item_count: cnt,
              top_level: c.top_level !== false,
            };
          }),
        };
      },
    };

    // --- Persistent Topbar + Banners + Content Shell (avoids full containerEl.empty() on tab switch) ---
    const curLang = isZh ? "zh" : "en";
    const curVer = this.plugin.manifest?.version ?? "1.0.0";
    const pendingRelVer = pfHost.getPendingReleaseNotesVersion?.() ?? "";
    const shellValid =
      this._shellCache !== null &&
      this._shellCache.containerEl === containerEl &&
      this._shellCache.lang === curLang &&
      this._shellCache.version === curVer &&
      this._shellCache.topbarHost.parentElement === containerEl &&
      this._shellCache.bannersHost.parentElement === containerEl &&
      this._shellCache.contentHost.parentElement === containerEl;

    if (!shellValid) {
      containerEl.empty();
      const topbarHost = containerEl.createDiv({ cls: "pf-set-topbar-host" });
      const bannersHost = containerEl.createDiv({ cls: "pf-set-banners-host" });
      const contentHost = containerEl.createDiv({ cls: "pf-set-content-host" });

      const topbar = renderV21TopBar(topbarHost, v21Host, activeV21Tab);
      if (pendingRelVer) {
        const brandLeft = topbar.querySelector<HTMLElement>(".pf-set-brand");
        if (brandLeft) {
          const relPill = brandLeft.createEl("button", {
            cls: "pf-cc-topbar-whatsnew",
            type: "button",
            text: isZh
              ? `v${pendingRelVer} 更新内容`
              : `v${pendingRelVer} ${t("topbar_whats_new")}`,
            attr: { "data-pf-testid": "release-notes-banner-open" },
          });
          relPill.addEventListener("click", () => {
            pfHost.openReleaseNotesModal?.();
          });
        }
      }
      const row1 =
        topbar.querySelector<HTMLElement>(".pf-set-topbar-row1") ?? topbar;
      const quickWrap = row1.createDiv({
        cls: "pf-set-topbar-right pf-cc-topbar-right",
      });
      const helpGroup = quickWrap.createDiv({
        cls: "pf-settings-topbar-help",
        attr: { "data-pf-testid": "settings-topbar-help" },
      });
      const guideBtn = helpGroup.createEl("button", {
        cls: "pf-help-link",
        text: "? 使用指南",
        attr: {
          type: "button",
          "data-pf-testid": "settings-open-quick-guide",
        },
      });
      guideBtn.addEventListener("click", () => {
        const tabHint: QuickGuideTabId =
          this.activeTab === "ocr_embed"
            ? "ocr"
            : this.activeTab === "fetch"
              ? "fetch"
              : this.activeTab === "kernel_storage"
                ? "troubleshoot"
                : "start";
        this._openQuickGuide(tabHint);
      });
      const feedbackBtn = helpGroup.createEl("button", {
        cls: "pf-help-link",
        text: "反馈问题",
        attr: {
          type: "button",
          "data-pf-testid": "settings-open-feedback",
        },
      });
      feedbackBtn.addEventListener("click", () => {
        this._openFeedbackModal(
          this.activeTab === "fetch" || this.activeTab === "ocr_embed"
            ? "fetch_ocr"
            : "bug"
        );
      });
      const quickInput = quickWrap.createEl("input", {
        cls: "pf-cc-quick-filter",
        type: "search",
        placeholder: t("cc_quick_filter_placeholder") || "Quick filter…",
        attr: {
          "aria-label": t("cc_quick_filter_aria") || "Quick filter modules",
          "data-pf-testid": "cc-quick-filter",
        },
      }) as HTMLInputElement;
      quickInput.value = this._quickFilterQuery;
      quickInput.addEventListener("input", () => {
        this._quickFilterQuery = quickInput.value.trim().toLowerCase();
        this._applyControlCenterQuickFilter(containerEl);
      });

      const tabButtons = Array.from(
        topbarHost.querySelectorAll<HTMLButtonElement>("button[data-pf-tab]")
      );
      this._shellCache = {
        containerEl,
        lang: curLang,
        version: curVer,
        topbarHost,
        bannersHost,
        contentHost,
        tabButtons,
        quickInput,
        bannerSig: "",
        tabPanels: new Map(),
      };
    } else {
      // Update active tab indicator in place without rebuilding topbar DOM
      for (const btn of this._shellCache!.tabButtons) {
        const isActive = btn.getAttribute("data-pf-tab") === activeV21Tab;
        btn.classList.toggle("pf-cc-topbar-tab--active", isActive);
        btn.setAttribute("aria-selected", String(isActive));
        btn.setAttribute("tabindex", isActive ? "0" : "-1");
      }
      if (
        this._shellCache!.quickInput &&
        this._shellCache!.quickInput.value !== this._quickFilterQuery
      ) {
        this._shellCache!.quickInput.value = this._quickFilterQuery;
      }
    }

    const shell = this._shellCache!;

    // --- Banners host (re-rendered only when banner visibility/content changes) ---
    // Confirmed fix: do NOT render the Vault Health top bar when already inside Tab 6 (`kernel_storage`).
    const pluginHealthAny = this.plugin as unknown as {
      getVaultHealth?: () =>
        | import("./client/paperforge-client").VaultHealthScanDto
        | null;
      refreshVaultHealth?: (opts?: {
        mode?: "fast" | "deep";
      }) => Promise<
        import("./client/paperforge-client").VaultHealthScanDto | null
      >;
      getClient?: () => import("./client/paperforge-client").PaperForgeClient;
    };
    const showHealthBar =
      this.activeTab !== "kernel_storage" && !v21Host.hasPendingUpgrade?.();
    const cachedHealth = showHealthBar
      ? (pluginHealthAny.getVaultHealth?.() ?? null)
      : null;
    const activeHealthItems = cachedHealth?.findings
      ? cachedHealth.findings.filter((f) => f.tier >= 1 && !f.dismissed)
      : [];
    const activeHealthCount = activeHealthItems.length;
    const leadHealthSig =
      activeHealthItems.length > 0
        ? `${activeHealthItems[0].finding_id}:${activeHealthItems[0].tier}`
        : "";
    const kernelAvailable =
      this._kernelStateCache?.engine_capabilities?.daemon?.available === true;
    const bannerSig = [
      this._configMigrationRequired || this._pluginNeedsConfigMigration()
        ? "m1"
        : "m0",
      warningsSig,
      kernelAvailable ? "k1" : "k0",
      showHealthBar ? `vh:${activeHealthCount}:${leadHealthSig}` : "vh:off",
    ].join("|");

    if (shell.bannerSig !== bannerSig) {
      shell.bannerSig = bannerSig;
      shell.bannersHost.empty();
      this._renderConfigMigrationBanner(shell.bannersHost);
      if (Array.isArray(warnings) && warnings.length > 0) {
        const banner = shell.bannersHost.createDiv({
          cls: "paperforge-migration-warning",
        });
        const keyNames = warnings
          .map((k: string) =>
            k === "paddleocr_api_key" ? "OCR" : "Smart Retrieval"
          )
          .join(", ");
        banner.createEl("strong", {
          text: t("migration_banner_title"),
        });
        banner.createEl("p", {
          text: t("migration_banner_body").replace("{modules}", keyNames),
        });
        banner.createEl("p", {
          text: t("migration_banner_next"),
          cls: "paperforge-manual-links",
        });
      }
      renderKernelDegradedBanner(shell.bannersHost, v21Host);
      if (showHealthBar) {
        renderVaultHealthBar(
          shell.bannersHost,
          {
            isZh: v21Host.isZh,
            getCachedHealth: () => pluginHealthAny.getVaultHealth?.() ?? null,
            scanHealth: (mode) =>
              pluginHealthAny.refreshVaultHealth?.({ mode }) ??
              Promise.resolve(null),
            applyHealth: (opts) =>
              pluginHealthAny.getClient?.()?.vaultHealthApply(opts) ??
              Promise.resolve(null),
            dismissFinding: (fid, scope) =>
              pluginHealthAny.getClient?.()?.vaultHealthDismiss(fid, scope) ??
              Promise.resolve(false),
            getHistory: (limit) =>
              pluginHealthAny.getClient?.()?.vaultHealthHistory(limit) ??
              Promise.resolve([]),
          },
          () => {
            this.activeTab = "kernel_storage";
            this.display();
          }
        );
      }
    }

    // --- Active Tab Content Container (reuses detached subtree when state is unchanged) ---
    const tabKey = `${this.activeTab}:${this._selectedDetailModule || ""}`;
    let settingsSig = "";
    try {
      settingsSig = JSON.stringify(this.plugin.settings);
    } catch {
      settingsSig = String(Date.now());
    }
    const tabStateSig = [
      curLang,
      this.activeTab,
      this._selectedDetailModule || "",
      this._setupOperation,
      this._setupPhase,
      this._configMigrationRequired ? "1" : "0",
      kernelAvailable ? "1" : "0",
      this._kernelStateCache?.engine_capabilities?.daemon?.version || "",
      activeHealthCount,
      this._agentPresenceCache ? "ap1" : "ap0",
      settingsSig,
    ].join("|");

    const cachedPanel = shell.tabPanels.get(tabKey);
    let contentEl: HTMLElement;
    if (cachedPanel && cachedPanel.sig === tabStateSig) {
      contentEl = cachedPanel.el;
      if (shell.contentHost.firstChild !== contentEl) {
        shell.contentHost.replaceChildren(contentEl);
      }
    } else {
      contentEl = document.createElement("div");
      contentEl.className =
        "paperforge-tab-content paperforge-tab-content--active";
      try {
        if (this.activeTab === "overview") {
          renderV21OverviewTab(contentEl, v21Host);
        } else if (this.activeTab === "zotero") {
          renderV21ZoteroTab(contentEl, v21Host);
        } else if (this.activeTab === "ocr_embed") {
          renderV21OcrEmbedTab(contentEl, v21Host);
          this._augmentOcrEmbedTab(contentEl);
        } else if (this.activeTab === "reading_trans") {
          renderV21ReadingTransTab(contentEl, v21Host);
        } else if (this.activeTab === "fetch") {
          renderV21FetchTab(contentEl, v21Host);
        } else if (this.activeTab === "kernel_storage") {
          renderV21KernelStorageTab(contentEl, v21Host);
          this._augmentKernelStorageTab(contentEl);
        } else if (
          process.env.PF_INCLUDE_GALLERY !== "0" &&
          this.activeTab === "module-detail"
        ) {
          this._renderModuleDetailTab(contentEl);
        } else if (this.activeTab === "storage") {
          this._renderStorageTab(contentEl);
        } else if (this.activeTab === "appearance") {
          this._renderAppearanceTab(contentEl);
        } else if (this.activeTab === "help") {
          this._renderHelpTab(contentEl);
        } else {
          renderV21OverviewTab(contentEl, v21Host);
        }
      } catch (err) {
        const actionable = resolveActionableError(err, {
          action: this.activeTab,
        });
        renderActionableErrorCard(contentEl, actionable, {
          onAction: (kind) => this._handleActionableErrorAction(kind),
        });
      }
      shell.tabPanels.set(tabKey, { el: contentEl, sig: tabStateSig });
      shell.contentHost.replaceChildren(contentEl);
    }

    // Focus restoration after render (Issue #77)
    // Do NOT consume _focusTargetId while Help tab is active —
    // focus targets for Overview must survive until Overview renders again.
    if (this._focusTargetId && this.activeTab !== "help") {
      let target = containerEl.querySelector<HTMLElement>(this._focusTargetId);
      // #86: If target not found (e.g., help card removed from overview),
      // fall back to first overview card
      if (!target && this.activeTab === "overview") {
        target = containerEl.querySelector(".pf-cc-module-card");
      }
      if (target) {
        try {
          target.focus();
        } catch {}
        this._focusTargetId = null;
      }
    }
    if (this._quickFilterQuery) {
      this._applyControlCenterQuickFilter(containerEl);
    }
    if (prevScrollTop > 0) {
      if (containerEl.scrollHeight >= prevScrollTop) {
        containerEl.scrollTop = prevScrollTop;
      } else if (containerEl.parentElement) {
        containerEl.parentElement.scrollTop = prevScrollTop;
      }
    }
  }

  private _openQuickGuide(initialTab: QuickGuideTabId = "hub"): void {
    const version = this.plugin.manifest?.version ?? "";
    const settingsRec = this.plugin.settings as unknown as Record<
      string,
      unknown
    >;
    new QuickGuideModal(this.app, {
      initialTab,
      version,
      ocrConfigured: Boolean(
        this.plugin.settings._paddleocr_configured ||
        settingsRec.mineru_configured
      ),
      onComplete: () => {
        if (this.plugin.settings._onboarding_guide_seen !== true) {
          this.plugin.settings._onboarding_guide_seen = true;
          void this.plugin.saveSettings();
        }
      },
      onOpenQuickKey: (onSaved) => this._openQuickKeyModal(onSaved),
      onOpenSettingsTab: (tabId: string) => {
        this.activeTab = tabId as typeof this.activeTab;
        this.display();
      },
      onOpenFeedback: () => this._openFeedbackModal("bug"),
    }).open();
  }

  private _openQuickKeyModal(onSaved?: () => void): void {
    const pluginAny = this.plugin as unknown as {
      getClient?: () => PaperForgeClient | null;
      _saveSecret?: (id: string, val: string) => Promise<void>;
    };
    const settingsRec = this.plugin.settings as unknown as Record<
      string,
      unknown
    >;
    new QuickKeyModal(this.app, {
      hasExistingToken: Boolean(this.plugin.settings._paddleocr_configured),
      notifyHost: this.plugin,
      onSaved,
      onSaveToken: async (sanitizedToken: string) => {
        const cli = pluginAny.getClient?.();
        if (cli && typeof cli.configSet === "function") {
          await cli.configSet("paddleocr_token", sanitizedToken);
        } else if (typeof pluginAny._saveSecret === "function") {
          await pluginAny._saveSecret("paddleocr_token", sanitizedToken);
        }
        this.plugin.settings.ocr_provider = "paddleocr";
        this.plugin.settings._paddleocr_configured = true;
        await this.plugin.saveSettings();
        this.display();
      },
    }).open();
  }

  private _openFeedbackModal(
    defaultCategory: FeedbackCategory = "bug",
    defaultIncludeDiagnostics = true
  ): void {
    const settingsRec = this.plugin.settings as unknown as Record<
      string,
      unknown
    >;
    const pluginAny = this.plugin as unknown as {
      getClient?: () => PaperForgeClient | null;
      _baseSnapshotCache?: {
        total_papers?: number;
        rows?: Record<string, unknown>;
      } | null;
    };
    const snap = pluginAny._baseSnapshotCache;
    const vaultNoteCount =
      typeof snap?.total_papers === "number"
        ? snap.total_papers
        : snap?.rows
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
      pluginVersion: this.plugin.manifest?.version ?? "unknown",
      daemonVersion:
        this._kernelStateCache?.engine_capabilities?.daemon?.version ?? null,
      ocrConfigured: Boolean(
        this.plugin.settings._paddleocr_configured ||
        settingsRec.mineru_configured
      ),
      ocrEngine: String(this.plugin.settings.ocr_provider ?? "native_pdf"),
      fetchMode: String(settingsRec.fetch_identity ?? "auto"),
      vaultNoteCount,
      relayUrl: resolvedRelayUrl,
      relayKey: resolvedRelayKey,
      defaultCategory,
      defaultIncludeDiagnostics,
      getClient: () => pluginAny.getClient?.() ?? null,
      notifyHost: this.plugin,
      saveBundleToVault: async (filename, zipBytes) => {
        const vp = this._getVaultBasePath();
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

  private _handleActionableErrorAction(kind: string, targetTab?: string): void {
    const normalizeTargetTab = (raw?: string): string => {
      if (!raw) return "overview";
      if (raw === "ocr") return "ocr_embed";
      if (raw === "general") return "overview";
      return CC_NAV_DESTINATIONS.includes(raw) ? raw : "overview";
    };
    if (kind === "open_quick_key") {
      this._openQuickKeyModal();
    } else if (kind === "open_quick_guide") {
      this._openQuickGuide("troubleshoot");
    } else if (kind === "open_feedback_modal") {
      this._openFeedbackModal("bug", true);
    } else if (kind === "copy_diagnostics") {
      const hostEl = document.createElement("div");
      this._buildAndCopyDiagnostic(hostEl);
      pfNotify(this.plugin, "已复制诊断信息", 3500);
    } else if (kind === "open_settings_tab") {
      this.activeTab = normalizeTargetTab(targetTab);
      this.display();
    } else if (kind === "run_webvpn_verify") {
      this.activeTab = "fetch";
      this.display();
    } else if (kind === "import_offline_daemon") {
      this.activeTab = "kernel_storage";
      this.display();
    } else {
      this.display();
    }
  }

  private _augmentOcrEmbedTab(contentEl: HTMLElement): void {
    if (contentEl.querySelector("[data-pf-testid='ocr-zero-support-bar']")) {
      return;
    }
    const bar = document.createElement("div");
    bar.className = "pf-settings-topbar-help";
    bar.setAttribute("data-pf-testid", "ocr-zero-support-bar");

    const guideLink = bar.createEl("button", {
      cls: "pf-help-link",
      text: "? OCR 怎么选（本地免费 vs 云端）",
      attr: { type: "button", "data-pf-testid": "ocr-open-quick-guide" },
    });
    guideLink.addEventListener("click", () => this._openQuickGuide("ocr"));

    const quickKeyBtn = bar.createEl("button", {
      cls: "pf-set-btn is-ghost",
      text: "60 秒配免费 OCR 令牌",
      attr: { type: "button", "data-pf-testid": "ocr-open-quick-key" },
    });
    quickKeyBtn.addEventListener("click", () => this._openQuickKeyModal());

    const anchor = contentEl.querySelector(".pf-set-panel") ?? contentEl;
    anchor.insertBefore(bar, anchor.firstChild);

    // Sanitize pasted OCR / API tokens automatically
    contentEl
      .querySelectorAll<HTMLInputElement>('input[type="password"]')
      .forEach((input) => {
        input.addEventListener("paste", (ev: ClipboardEvent) => {
          const raw = ev.clipboardData?.getData("text/plain");
          if (!raw) return;
          const cleaned = sanitizeApiKeyInput(raw);
          if (cleaned !== raw) {
            ev.preventDefault();
            input.value = cleaned;
            input.dispatchEvent(new Event("input", { bubbles: true }));
            input.dispatchEvent(new Event("change", { bubbles: true }));
          }
        });
      });
  }

  private _mountFetchIntro(introEl: HTMLElement): void {
    introEl.empty();
    introEl.createEl("strong", { text: "下载说明" });
    introEl.createEl("p", {
      text: "开放获取自动下载；订阅文献需校园网或 WebVPN；无权限或遇网站验证时可稍后重试或手动拖入 PDF。",
    });
    const fetchHelpRow = introEl.createDiv({
      cls: "pf-settings-topbar-help pf-fetch-honest-links",
    });
    const fetchGuideLink = fetchHelpRow.createEl("button", {
      cls: "pf-help-link",
      text: "? 查看校园网与下载说明",
      attr: { type: "button", "data-pf-testid": "fetch-open-guide" },
    });
    fetchGuideLink.addEventListener("click", () =>
      this._openQuickGuide("fetch")
    );
    const fetchFeedbackLink = fetchHelpRow.createEl("button", {
      cls: "pf-help-link",
      text: "反馈下载问题",
      attr: { type: "button", "data-pf-testid": "fetch-open-feedback" },
    });
    fetchFeedbackLink.addEventListener("click", () =>
      this._openFeedbackModal("fetch_ocr")
    );
  }

  private _mountFetchIdentityAndDetect(
    wrap: HTMLElement,
    sync: {
      applyConfigState: (patch: {
        school_id?: string;
        institution_mode?: "auto" | "direct" | "webvpn";
        webvpn_base?: string;
      }) => void;
      refreshDiagnostics: (force?: boolean) => void;
    }
  ): void {
    const settingsRec = this.plugin.settings as unknown as Record<
      string,
      unknown
    >;
    const pluginAny = this.plugin as unknown as {
      getClient?: () => PaperForgeClient | null;
    };

    // 4-identity selector
    const grid = wrap.createDiv({
      cls: "pf-fetch-identity-grid",
      attr: {
        role: "radiogroup",
        "aria-label": "选择你的文献下载网络身份",
        "data-pf-testid": "fetch-identity-grid",
      },
    });
    let currentIdentity = String(settingsRec.fetch_identity ?? "webvpn");
    const identityButtons: Array<{ id: string; btn: HTMLButtonElement }> = [];
    const syncIdentityActive = () => {
      for (const item of identityButtons) {
        const active = item.id === currentIdentity;
        item.btn.classList.toggle("is-active", active);
        item.btn.setAttribute("aria-checked", String(active));
      }
    };
    for (const ident of FETCH_IDENTITIES) {
      const btn = grid.createEl("button", {
        cls: `pf-fetch-identity-card${ident.id === currentIdentity ? " is-active" : ""}`,
        attr: {
          type: "button",
          role: "radio",
          "aria-checked": String(ident.id === currentIdentity),
          "data-pf-fetch-identity": ident.id,
        },
      }) as HTMLButtonElement;
      btn.createEl("strong", { text: ident.label });
      btn.createEl("span", { text: ident.desc });
      btn.addEventListener("click", () => {
        currentIdentity = ident.id;
        settingsRec.fetch_identity = ident.id;
        syncIdentityActive();
        void this.plugin.saveSettings();
        const cfgPatch: {
          institution_mode: "auto" | "direct" | "webvpn";
          institution_enabled: boolean;
        } =
          ident.id === "campus_direct"
            ? { institution_mode: "direct", institution_enabled: true }
            : ident.id === "webvpn"
              ? { institution_mode: "webvpn", institution_enabled: true }
              : { institution_mode: "auto", institution_enabled: false };
        sync.applyConfigState({ institution_mode: cfgPatch.institution_mode });
        const cli = pluginAny.getClient?.();
        if (cli && typeof cli.nativeFetchConfigure === "function") {
          void cli
            .nativeFetchConfigure(cfgPatch)
            .then(() => sync.refreshDiagnostics(true))
            .catch(() => undefined);
        }
        pfNotify(this.plugin, `已切换下载身份：${ident.label}`, 3500);
      });
      identityButtons.push({ id: ident.id, btn });
    }

    // Inline WebVPN URL smart detector inside the same card
    const detectCard = wrap.createDiv({ cls: "pf-fetch-detect-row" });
    detectCard.createEl("label", {
      cls: "pf-set-row-label",
      text: "粘贴学校 WebVPN / 图书馆链接，一键智能识别",
    });
    const detectRow = detectCard.createDiv({ cls: "pf-fetch-detect-inline" });
    const detectInput = detectRow.createEl("input", {
      cls: "pf-set-input is-mono pf-fetch-detect-input",
      type: "url",
      placeholder: "https://webvpn.example.edu.cn/...",
      attr: { "data-pf-testid": "webvpn-detect-input" },
    }) as HTMLInputElement;
    const detectBtn = detectRow.createEl("button", {
      cls: "pf-set-btn is-ghost",
      text: "智能识别",
      attr: { type: "button", "data-pf-testid": "webvpn-detect-btn" },
    }) as HTMLButtonElement;
    const detectOut = detectCard.createDiv({
      cls: "pf-feedback-status pf-fetch-detect-result",
      attr: { "data-pf-testid": "webvpn-detect-result" },
    });
    detectBtn.addEventListener("click", () => {
      const url = detectInput.value.trim();
      if (!url) {
        detectOut.textContent = "请先粘贴学校 WebVPN 或校外访问链接。";
        return;
      }
      const cli = pluginAny.getClient?.();
      if (!cli || typeof cli.fetchDetectUrl !== "function") {
        detectOut.textContent = "本地核心服务尚未就绪，请先启动服务后再试。";
        return;
      }
      detectBtn.disabled = true;
      detectOut.textContent = "正在识别链接模式…";
      void cli
        .fetchDetectUrl(url)
        .then((res: Record<string, unknown> | null) => {
          detectOut.empty();
          if (!res) {
            detectOut.textContent = "未获取到识别结果。";
            return;
          }
          const mode = String(res.detected_mode ?? "unknown");
          const school =
            res.matched_school && typeof res.matched_school === "object"
              ? String(
                  (res.matched_school as Record<string, unknown>).name ?? ""
                )
              : "";
          const explanation = String(res.explanation_zh ?? `识别模式：${mode}`);
          detectOut.createEl("span", {
            text: school
              ? `${explanation}（匹配学校：${school}）`
              : explanation,
          });
          const suggested = res.suggested_config as Record<
            string,
            unknown
          > | null;
          if (suggested && mode !== "unknown") {
            const applyBtn = detectOut.createEl("button", {
              cls: "pf-set-btn mod-cta",
              text: "一键应用此配置",
              attr: {
                type: "button",
                "data-pf-testid": "webvpn-detect-apply",
              },
            });
            applyBtn.addEventListener("click", () => {
              const rawMode = String(suggested.institution_mode ?? "auto");
              const instMode: "auto" | "direct" | "webvpn" =
                rawMode === "direct" || rawMode === "webvpn" ? rawMode : "auto";
              const webvpnBase = suggested.webvpn_base
                ? String(suggested.webvpn_base)
                : undefined;
              const schoolId = suggested.school_id
                ? String(suggested.school_id)
                : undefined;
              if (typeof cli.nativeFetchConfigure === "function") {
                void cli
                  .nativeFetchConfigure({
                    institution_mode: instMode,
                    institution_enabled: true,
                    webvpn_base: webvpnBase,
                    school_id: schoolId,
                  })
                  .then(() => {
                    const nextIdent =
                      instMode === "direct" ? "campus_direct" : "webvpn";
                    currentIdentity = nextIdent;
                    settingsRec.fetch_identity = nextIdent;
                    syncIdentityActive();
                    void this.plugin.saveSettings();
                    sync.applyConfigState({
                      institution_mode: instMode,
                      school_id: schoolId ?? "",
                      webvpn_base: webvpnBase ?? "",
                    });
                    sync.refreshDiagnostics(true);
                    pfNotify(this.plugin, "已应用识别出的校园网配置", 4000);
                  })
                  .catch((err: unknown) => {
                    pfNotify(this.plugin, formatHumanError(err), 5000);
                  });
              }
            });
          }
        })
        .catch((err: unknown) => {
          detectOut.textContent = `识别失败：${formatHumanError(err)}`;
        })
        .finally(() => {
          detectBtn.disabled = false;
        });
    });
  }

  private _mountFetchVerifyButton(
    actionsEl: HTMLElement,
    proofHost: HTMLElement
  ): void {
    const pluginAny = this.plugin as unknown as {
      getClient?: () => PaperForgeClient | null;
    };
    const verifyBtn = actionsEl.createEl("button", {
      cls: "pf-set-btn",
      text: "实测通道是否真生效",
      attr: { type: "button", "data-pf-testid": "webvpn-live-verify-btn" },
    }) as HTMLButtonElement;
    verifyBtn.addEventListener("click", () => {
      const cli = pluginAny.getClient?.();
      if (!cli || typeof cli.fetchDiagnostics !== "function") {
        proofHost.empty();
        renderActionableErrorCard(
          proofHost,
          resolveActionableError("no_native_daemon", { action: "fetch" }),
          { onAction: (k, tab) => this._handleActionableErrorAction(k, tab) }
        );
        return;
      }
      verifyBtn.disabled = true;
      proofHost.empty();
      proofHost.createEl("p", {
        text: "正在执行 3 层实测（票据 / 网关 / 出版商风控）…",
      });
      void cli
        .fetchDiagnostics({ live_verify: true })
        .then((res: unknown) => {
          proofHost.empty();
          renderWebVpnProofCard(proofHost, res);
        })
        .catch((err: unknown) => {
          proofHost.empty();
          renderActionableErrorCard(
            proofHost,
            resolveActionableError(err, { action: "fetch" }),
            { onAction: (k, tab) => this._handleActionableErrorAction(k, tab) }
          );
        })
        .finally(() => {
          verifyBtn.disabled = false;
        });
    });
  }

  private _augmentKernelStorageTab(contentEl: HTMLElement): void {
    if (
      contentEl.querySelector(
        "[data-pf-testid='maintenance-zero-support-card']"
      )
    ) {
      return;
    }
    const panel =
      contentEl.querySelector<HTMLElement>(".pf-set-panel") ?? contentEl;
    const card = panel.createDiv({
      cls: "pf-fetch-honest-note",
      attr: { "data-pf-testid": "maintenance-zero-support-card" },
    });
    card.createEl("strong", { text: "离线引擎与诊断" });
    card.createEl("p", {
      text: "下载受阻或被杀毒拦截时，可手动导入官方离线引擎包。",
    });

    const actions = card.createDiv({ cls: "pf-feedback-actions" });
    const statusEl = card.createDiv({
      cls: "pf-feedback-status",
      attr: { "data-pf-testid": "offline-daemon-import-status" },
    });

    const importBtn = actions.createEl("button", {
      cls: "pf-set-btn is-ghost",
      text: "导入离线引擎包",
      attr: { type: "button", "data-pf-testid": "import-offline-daemon-btn" },
    });
    const fileInput = card.createEl("input", {
      type: "file",
      attr: {
        style: "display:none",
        "data-pf-testid": "import-offline-daemon-input",
      },
    }) as HTMLInputElement;
    importBtn.addEventListener("click", () => {
      fileInput.click();
    });
    fileInput.addEventListener("change", () => {
      const f = fileInput.files?.[0] as (File & { path?: string }) | undefined;
      if (!f) return;
      const filePath = String(f.path ?? "").trim();
      if (!filePath) {
        statusEl.textContent =
          "无法读取本地文件路径，请在桌面端 Obsidian 中选择文件。";
        return;
      }
      const res = importOfflineDaemonBinary(filePath);
      statusEl.textContent = res.message;
      pfNotify(this.plugin, res.message, 5000);
      if (res.ok) {
        this.display();
      }
    });

    const diagBtn = actions.createEl("button", {
      cls: "pf-set-btn mod-cta",
      text: "导出脱敏诊断包 / 发送反馈",
      attr: {
        type: "button",
        "data-pf-testid": "maintenance-open-feedback-btn",
      },
    });
    diagBtn.addEventListener("click", () => {
      this._openFeedbackModal("bug", true);
    });
  }

  /** #15: a row matches when its visible text, its module id, or that
   *  module's search aliases contain the query — 「向量」/「Embedding」reach
   *  Smart Retrieval and 「Python」reaches the Foundation even though the
   *  row never spells those words. */
  private _quickFilterRowMatches(row: HTMLElement, q: string): boolean {
    if (!q) return true;
    const mod = row.getAttribute("data-module") || "";
    const alias = CC_MODULE_SEARCH_ALIASES[mod] || "";
    const haystack = `${row.textContent || ""} ${mod} ${alias}`.toLowerCase();
    return haystack.includes(q);
  }

  /** #15: a filter that hides everything must still say so — and offer the
   *  way back out (清除入口). The empty state is created lazily inside the
   *  overview control center; `display()` wipes it, so it is rebuilt here. */
  private _updateQuickFilterEmptyState(
    root: HTMLElement,
    q: string,
    visibleCount: number
  ): void {
    let box = root.querySelector<HTMLElement>(
      '[data-pf-testid="cc-filter-empty"]'
    );
    if (!q || visibleCount > 0) {
      box?.classList.add("pf-is-hidden");
      return;
    }
    if (!box) {
      const host =
        root.querySelector<HTMLElement>(".pf-control-center") ??
        root.querySelector<HTMLElement>(".paperforge-tab-content") ??
        root;
      box = renderEmptyState(host, {
        title: t("cc_filter_empty_title"),
        subtitle: t("cc_filter_empty_hint").replace("{query}", q),
        actionLabel: t("cc_filter_clear"),
        onAction: () => this._clearQuickFilter(root),
      });
      box.setAttribute("data-pf-testid", "cc-filter-empty");
      const summary = host.querySelector(".pf-cc-summary");
      if (summary && summary.parentElement === host) {
        summary.after(box);
      }
    }
    const subtitle = box.querySelector<HTMLElement>(".pf-kit-empty-sub");
    if (subtitle) {
      subtitle.textContent = t("cc_filter_empty_hint").replace("{query}", q);
    }
    box.classList.remove("pf-is-hidden");
  }

  private _clearQuickFilter(root: HTMLElement): void {
    this._quickFilterQuery = "";
    const input = root.querySelector<HTMLInputElement>(
      '[data-pf-testid="cc-quick-filter"]'
    );
    if (input) input.value = "";
    this._applyControlCenterQuickFilter(root);
    input?.focus();
  }

  private _applyControlCenterQuickFilter(
    root: HTMLElement,
    rawQuery?: string
  ): void {
    const q = (rawQuery ?? this._quickFilterQuery).trim().toLowerCase();
    this._quickFilterQuery = q;

    const overviewRows = Array.from(
      root.querySelectorAll<HTMLElement>(
        ".pf-cc-accordion-item, .pf-cc-module-card, .pf-maintenance-inbox-item, .pf-cc-nav-row, .pf-cc-row"
      )
    );
    const hasOverviewRows = overviewRows.length > 0;
    const setHidden = (el: HTMLElement, hidden: boolean) => {
      el.classList.toggle("pf-filter-hidden", hidden);
      el.classList.toggle("pf-is-filtered-out", hidden);
    };

    let visibleCount = 0;
    if (hasOverviewRows) {
      for (const row of overviewRows) {
        const match = this._quickFilterRowMatches(row, q);
        setHidden(row, !match);
        if (match) visibleCount += 1;
      }
      const lists = Array.from(
        root.querySelectorAll<HTMLElement>(".pf-cc-module-list")
      );
      for (const list of lists) {
        const items = Array.from(
          list.querySelectorAll<HTMLElement>(".pf-cc-nav-row, .pf-cc-row")
        );
        const anyVisible =
          !q || items.some((i) => !i.classList.contains("pf-filter-hidden"));
        setHidden(list, items.length > 0 && !anyVisible);
        const prev = list.previousElementSibling as HTMLElement | null;
        if (prev && prev.classList.contains("pf-cc-section-head")) {
          setHidden(prev, items.length > 0 && !anyVisible);
        }
      }
    } else {
      const units = Array.from(
        root.querySelectorAll<HTMLElement>(
          ".pf-set-card, .pf-set-provider-card, .pf-upgrade-maint-section, .pf-set-row"
        )
      ).filter((el) => {
        if (el.classList.contains("pf-set-row")) {
          return !el.parentElement?.closest(
            ".pf-set-card, .pf-set-provider-card, .pf-upgrade-maint-section"
          );
        }
        return true;
      });
      for (const unit of units) {
        const match = this._quickFilterRowMatches(unit, q);
        setHidden(unit, !match);
        if (match) visibleCount += 1;
      }
      const wrappers = Array.from(
        root.querySelectorAll<HTMLElement>(".pf-set-section, .pf-set-group")
      );
      // Reveal wrapper if query is empty or section title itself matches, else hide when all units inside are hidden
      for (const wrap of wrappers) {
        if (!q) {
          setHidden(wrap, false);
          continue;
        }
        const innerUnits = units.filter((u) => wrap.contains(u));
        if (innerUnits.length === 0) {
          const match = this._quickFilterRowMatches(wrap, q);
          setHidden(wrap, !match);
          if (match) visibleCount += 1;
          continue;
        }
        const headText =
          wrap
            .querySelector<HTMLElement>(":scope > .pf-set-section-head")
            ?.textContent?.toLowerCase() ?? "";
        if (headText && headText.includes(q)) {
          for (const u of innerUnits) setHidden(u, false);
          setHidden(wrap, false);
          visibleCount += innerUnits.length;
          continue;
        }
        const anyVisible = innerUnits.some(
          (u) => !u.classList.contains("pf-filter-hidden")
        );
        setHidden(wrap, !anyVisible);
      }
    }

    this._updateQuickFilterEmptyState(root, q, visibleCount);
  }
  private _client: PaperForgeClient | null = null;

  getClient(): PaperForgeClient {
    if (this._client) return this._client;
    // Ticket 07 step 6 item 4 (P1 closure condition): Settings NEVER
    // constructs its own client — a second PaperForgeClient would be a
    // second OperationLock/long-task owner. Fail closed on the singleton.
    const singleton = (this.plugin as any)?.getClient;
    if (typeof singleton !== "function") {
      throw new Error(
        "PaperForge client unavailable: plugin.getClient singleton is missing"
      );
    }
    this._client = singleton.call(this.plugin);
    return this._client!;
  }

  private _pluginNeedsConfigMigration(): boolean {
    const fn = (
      this.plugin as unknown as { needsConfigMigration?: () => boolean }
    )?.needsConfigMigration;
    return typeof fn === "function" ? Boolean(fn.call(this.plugin)) : false;
  }

  private _isLegacyVaultPresent(): boolean {
    if (this._isVeteranUpgradePending()) return true;
    if (this._configMigrationRequired || this._pluginNeedsConfigMigration()) {
      return true;
    }
    const vaultPath = this._getVaultBasePath();
    if (!vaultPath) return false;
    try {
      return fs.existsSync(path.join(vaultPath, "paperforge.json"));
    } catch {
      return false;
    }
  }

  private async _tryAutoMigrateConfigOnce(): Promise<boolean> {
    if (this._autoConfigMigrateAttempted) return false;
    const cli = this.getClient() as PaperForgeClient & {
      configMigrate?: (dryRun?: boolean) => Promise<{ warnings?: string[] }>;
    };
    if (typeof cli?.configMigrate !== "function") return false;
    this._autoConfigMigrateAttempted = true;
    try {
      const dry = await cli.configMigrate(true);
      const hasWarnings =
        Array.isArray(dry?.warnings) && dry.warnings.length > 0;
      if (hasWarnings) return false;
      await cli.configMigrate(false);
      this._configMigrationRequired = false;
      const hydrate = (
        this.plugin as unknown as {
          hydrateConfigMirrors?: () => Promise<void>;
        }
      )?.hydrateConfigMirrors;
      if (typeof hydrate === "function") {
        await hydrate.call(this.plugin).catch(() => undefined);
      }
      this._refreshPfConfig();
      return true;
    } catch {
      return false;
    }
  }

  private _renderConfigMigrationBanner(containerEl: HTMLElement): void {
    if (!this._configMigrationRequired && !this._pluginNeedsConfigMigration()) {
      return;
    }
    const banner = containerEl.createDiv({
      cls: "paperforge-migration-warning",
      attr: { "data-pf-testid": "config-migration-banner" },
    });
    banner.createEl("strong", {
      text: t("config_migration_banner_title"),
    });
    banner.createEl("p", {
      text: t("config_migration_banner_desc"),
    });
    const row = banner.createDiv({ cls: "pf-btn-row" });
    const btn = row.createEl("button", {
      cls: "pf-btn pf-btn-primary",
      text: this._configMigrating
        ? t("config_migration_banner_running")
        : t("config_migration_banner_btn"),
      attr: {
        type: "button",
        "data-pf-testid": "config-migration-btn",
      },
    }) as HTMLButtonElement;
    btn.disabled = this._configMigrating;
    const status = row.createEl("span", {
      cls: "pf-test-conn-status",
      attr: { role: "status" },
    });
    btn.addEventListener("click", () => {
      if (this._configMigrating) return;
      this._configMigrating = true;
      btn.disabled = true;
      btn.textContent = t("config_migration_banner_running");
      status.className = "pf-test-conn-status";
      status.textContent = "";
      void (async () => {
        try {
          await this.getClient().configMigrate(false);
          this._configMigrationRequired = false;
          this._autoConfigMigrateAttempted = false;
          const hydrate = (
            this.plugin as unknown as {
              hydrateConfigMirrors?: () => Promise<void>;
            }
          )?.hydrateConfigMirrors;
          if (typeof hydrate === "function") {
            await hydrate.call(this.plugin).catch(() => undefined);
          }
          this._refreshPfConfig();
          pfNotify(this, t("config_migration_banner_done"));
          this.display();
        } catch (err) {
          status.className = "pf-test-conn-status is-err";
          status.textContent = t("config_migration_banner_failed").replace(
            "{reason}",
            formatHumanError(err)
          );
          btn.disabled = false;
          btn.textContent = t("config_migration_banner_btn");
        } finally {
          this._configMigrating = false;
        }
      })();
    });
  }

  private _isVeteranUpgradePending(): boolean {
    const getter = (
      this.plugin as unknown as {
        getUpgradePlanCache?: () => {
          provenance?: { needs_upgrade?: boolean };
        } | null;
      }
    )?.getUpgradePlanCache;
    return Boolean(
      typeof getter === "function" &&
      getter.call(this.plugin)?.provenance?.needs_upgrade
    );
  }

  private _openVeteranUpgradeModal(): boolean {
    const opener = (
      this.plugin as unknown as { openUpgradeModal?: () => Promise<void> }
    )?.openUpgradeModal;
    if (typeof opener !== "function") return false;
    void opener.call(this.plugin);
    return true;
  }

  /** Start stage 1 from a plugin-owned recovery entry point. */
  openSetupJourney(): void {
    this._startSetupJourney(1);
  }

  private _startSetupJourney(
    stage: 1 | 2 | 3 | 4 = 1,
    reinstall = false
  ): void {
    if (stage === 2 && this._isVeteranUpgradePending()) {
      if (this._openVeteranUpgradeModal()) {
        return;
      }
    }
    this._setupStage = stage;
    this._setupReinstallRequested = reinstall;
    this._setupJourneyExplicitlyOpened = true;
    this._setupOperation = "idle";
    this._setupFeedback = null;
    this._setupFailureDetail = null;
    // An EXPLICIT request to start the journey always wins: without this,
    // leaving the wizard (Later / Home) left the session flag set and the
    // next "install"/"reinstall" click silently did nothing.
    this._setupJourneyDismissedForSession = false;
    this._setupCompleteBeforeJourney =
      this.plugin.settings._setup_complete !== false;
    this._setupOpenStep = null;
    this.display();
  }

  /** One bounded line naming the real install failure (never the whole log). */
  private _formatSetupFailure(error: unknown): string {
    const raw =
      typeof error === "string"
        ? error
        : error instanceof Error
          ? error.message
          : String(error ?? "unknown error");
    const firstLine = raw.split(/\r?\n/).find((line) => line.trim()) ?? raw;
    const bounded = firstLine.trim();
    return bounded.length > 220 ? `${bounded.slice(0, 220)}…` : bounded;
  }

  /** Bounded one-line detail for per-key config failures (write/readback). */
  private _formatConfigFailures(
    failures: Array<{ key: string; reason: string }>
  ): string {
    const text = failures.map((f) => `${f.key}: ${f.reason}`).join(" · ");
    return text.length > 400 ? `${text.slice(0, 400)}…` : text;
  }

  /** Pick a native OS directory via Electron dialog or hidden webkitdirectory input. */
  private async _pickFolderPath(hostEl: HTMLElement): Promise<string | null> {
    try {
      const electron = require("electron") as {
        remote?: {
          dialog?: {
            showOpenDialog?: (opts: {
              properties: string[];
            }) => Promise<{ canceled: boolean; filePaths: string[] }>;
          };
        };
        webUtils?: { getPathForFile?: (file: File) => string };
      };
      const dialog = electron?.remote?.dialog;
      if (dialog?.showOpenDialog) {
        const res = await dialog.showOpenDialog({
          properties: ["openDirectory"],
        });
        if (!res.canceled && res.filePaths?.[0]) {
          return res.filePaths[0];
        }
        return null;
      }
    } catch {
      // Electron remote unavailable in newer Obsidian builds; use DOM directory input fallback.
    }
    return new Promise<string | null>((resolve) => {
      const picker = hostEl.createEl("input", {
        attr: {
          type: "file",
          webkitdirectory: "",
          style: "display:none",
        },
      }) as HTMLInputElement & { webkitdirectory: boolean };
      picker.webkitdirectory = true;
      const cleanup = () => {
        try {
          picker.remove();
        } catch {
          // ignore
        }
      };
      picker.addEventListener("change", () => {
        const file = picker.files?.[0] as
          | (File & { path?: string; webkitRelativePath?: string })
          | undefined;
        cleanup();
        if (!file) {
          resolve(null);
          return;
        }
        let fullPath = file.path || "";
        if (!fullPath) {
          try {
            const electron = require("electron") as {
              webUtils?: { getPathForFile?: (f: File) => string };
            };
            fullPath = electron?.webUtils?.getPathForFile?.(file) || "";
          } catch {
            fullPath = "";
          }
        }
        if (!fullPath) {
          resolve(null);
          return;
        }
        const rel = (file.webkitRelativePath || "").replace(/\\/g, "/");
        const parts = rel.split("/").filter(Boolean);
        let dir = path.dirname(fullPath);
        for (let i = 1; i < parts.length - 1; i += 1) {
          dir = path.dirname(dir);
        }
        resolve(dir);
      });
      picker.addEventListener("cancel", () => {
        cleanup();
        resolve(null);
      });
      picker.click();
    });
  }

  /** Unknown and failed scans must never imply a whole-library import. */
  private _zoteroCollectionsKnown(): boolean {
    return Boolean(
      this._zoteroDetectData?.found &&
      !this._zoteroDetectBusy &&
      !this._zoteroDetectError &&
      Array.isArray(this._zoteroDetectData.collections)
    );
  }

  /** Visible note explaining that a saved folder selection is being retained
   * while detection is unknown (empty string when nothing is retained). */
  private _retainedZoteroScopeNote(isZh: boolean): string {
    if (this._zoteroCollectionsKnown()) return "";
    const saved = normalizeZoteroScopeSelection(
      this.plugin.settings.zotero_selected_collections
    ).filter((k) => k !== "*");
    if (saved.length === 0) return "";
    return isZh
      ? `（检测未完成，已保留你上次选择的 ${saved.length} 个文件夹，不会扩大到全库）`
      : ` (detection pending/failed — your previous ${saved.length} folder selection is retained, not widened to the whole library)`;
  }

  private _applyLibraryConfiguration(opts?: {
    autoCompleteOnSuccess?: boolean;
    stayInPlace?: boolean;
    allowBlankAsAll?: boolean;
    stayInV21Tab?: boolean;
  }): void {
    if (this._setupOperation === "running") return;
    this._setupOperation = "running";
    this._setupPhase = "configuring";
    this._setupFeedback = null;
    this._setupFailureDetail = null;
    const settings = this.plugin.settings;
    let effectiveZoteroDir =
      settings.zotero_data_dir?.trim() ||
      (this._zoteroDetectData?.found
        ? this._zoteroDetectData.zotero_dir?.trim()
        : "") ||
      "";
    if (effectiveZoteroDir && !settings.zotero_data_dir?.trim()) {
      settings.zotero_data_dir = effectiveZoteroDir;
    }

    const rawSelectedNorm = normalizeZoteroScopeSelection(
      settings.zotero_selected_collections
    );
    const v21ExplicitBlankAsAll =
      opts?.allowBlankAsAll === true &&
      settings.zotero_source_mode !== "bbt" &&
      (rawSelectedNorm.length === 0 || rawSelectedNorm.includes("*"));
    const v21ExplicitKeys =
      opts?.allowBlankAsAll === true &&
      settings.zotero_source_mode !== "bbt" &&
      rawSelectedNorm.length > 0 &&
      !rawSelectedNorm.includes("*")
        ? rawSelectedNorm
        : [];

    const detCols = this._zoteroDetectData?.collections ?? [];
    const detTopCols = detCols.filter((c) => c.top_level !== false);
    const setupSelectableCols = detTopCols.length > 0 ? detTopCols : detCols;
    const setupScopeEval = evaluateZoteroImportScope({
      totalPapers: this._zoteroDetectData?.total_papers ?? 0,
      collections: setupSelectableCols,
      selected: settings.zotero_selected_collections,
      collectionsKnown: this._zoteroCollectionsKnown(),
    });
    if (
      settings.zotero_source_mode !== "bbt" &&
      !v21ExplicitBlankAsAll &&
      v21ExplicitKeys.length === 0 &&
      setupScopeEval.requiresFolderChoice
    ) {
      this._setupOperation = "failed";
      this._setupPhase = "idle";
      this._setupOpenStep = "scope";
      const isZhScope = getActiveLang(this.app) === "zh";
      this._setupFeedback = !setupScopeEval.collectionsKnown
        ? isZhScope
          ? "尚未确认 Zotero 文件夹列表（检测中或检测失败），已保留你之前的选择，不会扩大到全库。请重新检测文件夹，或等检测完成后勾选要同步的文件夹（或「导入整个 Zotero 文库」）。"
          : 'The Zotero folder list is not confirmed yet (still detecting or detection failed). Your previous selection is retained and will not be widened to the whole library. Re-detect folders, or wait for detection and select folders (or "Import entire Zotero library").'
        : setupScopeEval.staleKeys.length > 0
          ? isZhScope
            ? "你上次选择的文件夹已不在当前 Zotero 文库中，请重新勾选要同步的文件夹（或「导入整个 Zotero 文库」）。"
            : 'Your previously selected folders no longer exist in this Zotero library. Please select folders again (or "Import entire Zotero library").'
          : isZhScope
            ? "请先在第 2 步勾选要同步的 Zotero 课题文件夹，或勾选底部「导入整个 Zotero 文库」。"
            : 'Please select Zotero folders in Step 2 (or check "Import entire Zotero library") before syncing.';
      this.display();
      return;
    }
    this._libraryConfigDraftDirty = true;
    const selectedAtApply = normalizeZoteroScopeSelection(
      settings.zotero_selected_collections
    );
    const sourceAtApply = settings.zotero_source_mode;
    // #142 / C0: mutations route through typed CLI commands; the plugin never
    // writes paperforge.json directly. Run `setup` FIRST so fresh vaults create
    // paperforge.json before configSet/configList read it (fixes config.not_found deadlock).
    void (async () => {
      let libraryConfigured = false;
      const problems: Array<{ key: string; reason: string }> = [];
      const envOverridden: string[] = [];

      let setupClientOwnsFailure = false;
      try {
        const client = this.getClient();
        if (
          !effectiveZoteroDir &&
          opts?.allowBlankAsAll === true &&
          typeof client.zoteroDetect === "function"
        ) {
          const det = await client.zoteroDetect().catch(() => null);
          if (det?.found) {
            this._zoteroDetectData = det;
            this._zoteroDetectRan = true;
            this._zoteroDetectError = null;
            if (det.zotero_dir?.trim()) {
              effectiveZoteroDir = det.zotero_dir.trim();
              settings.zotero_data_dir = effectiveZoteroDir;
            }
          }
        }
        const paths: Record<string, string | undefined> = {
          zotero_data_dir: effectiveZoteroDir || settings.zotero_data_dir,
          system_dir: settings.system_dir,
          resources_dir: settings.resources_dir,
          literature_dir: settings.literature_dir,
          base_dir: settings.base_dir,
        };
        await this.plugin.saveSettings();
        setupClientOwnsFailure = true;
        const hydrated =
          Boolean(this._getVaultBasePath()) &&
          !resolveVaultPaths(this._getVaultBasePath())?.configWarning;
        const defaultSysDir = hydrated ? "System" : ".paperforge";
        const preSetupCollections: string[] =
          settings.zotero_source_mode === "bbt"
            ? normalizeZoteroScopeSelection(
                settings.zotero_selected_collections
              )
            : v21ExplicitBlankAsAll
              ? ["*"]
              : v21ExplicitKeys.length > 0
                ? v21ExplicitKeys
                : setupScopeEval.explicitAll
                  ? ["*"]
                  : setupScopeEval.selectedKeys;
        const handle = client.setup(
          {
            systemDir: settings.system_dir?.trim() || defaultSysDir,
            resourcesDir: settings.resources_dir?.trim() || "Resources",
            literatureDir: settings.literature_dir?.trim() || "Literature",
            baseDir: settings.base_dir?.trim() || "Bases",
            zoteroData: effectiveZoteroDir || undefined,
            zoteroSelectedCollections:
              preSetupCollections.length > 0 ? preSetupCollections : undefined,
            agent: settings.agent_platform || "opencode",
            modular: true,
          },
          {
            onEvent: (ev) => {
              if (ev.event === "phase") {
                this._setupFeedback = `${t("setup_library_configuring") || "Configuring"}: ${ev.phase ?? ""}`;
                this._scheduleDisplay();
              }
            },
          }
        );
        const outcome = await handle.outcome;
        if (!outcome.ok) {
          if (outcome.cancelled) {
            this._setupOperation = "idle";
            this._setupPhase = "idle";
            this._setupFeedback = t("setup_install_cancelled");
            this.display();
            return;
          }
          this._setupOperation = "failed";
          this._setupPhase = "idle";
          this._setupFeedback = t("setup_library_config_failed");
          const rawOutcome = outcome as unknown as {
            error?: unknown;
            reason?: unknown;
          };
          const detail =
            typeof rawOutcome?.error === "string"
              ? rawOutcome.error
              : typeof rawOutcome?.reason === "string"
                ? rawOutcome.reason
                : "";
          if (detail) this._setupFailureDetail = detail;
          this.display();
          return;
        }
        setupClientOwnsFailure = false;

        // Read back canonical config and sequentially reconcile any overridden/changed fields.
        let listed = await client.configList();
        const wantedEntries: Array<{ key: string; value: string }> = [];
        let patchedAny = false;
        for (const [key, raw] of Object.entries(paths)) {
          const wanted = raw?.trim();
          if (!wanted) continue;
          wantedEntries.push({ key, value: wanted });
          const existing = listed.fields.find((f) => f.key === key);
          if (String(existing?.stored_value ?? "").trim() !== wanted) {
            patchedAny = true;
            try {
              await client.configSet(key, wanted);
            } catch (e) {
              problems.push({ key, reason: this._formatSetupFailure(e) });
            }
          }
        }

        if (problems.length === 0 && wantedEntries.length > 0) {
          if (patchedAny) listed = await client.configList();
          for (const { key, value } of wantedEntries) {
            const field = listed.fields.find((f) => f.key === key);
            if (!field) {
              problems.push({ key, reason: "missing from the backend config" });
              continue;
            }
            const stored = String(field.stored_value ?? "").trim();
            if (stored !== value) {
              problems.push({
                key,
                reason:
                  `backend stored ${JSON.stringify(stored)}, expected ` +
                  JSON.stringify(value) +
                  (field.source === "environment"
                    ? ` (environment override ${field.environment ?? "set"} in effect)`
                    : ""),
              });
            }
            if (
              field.source === "environment" &&
              String(field.value ?? "").trim() !== value
            ) {
              envOverridden.push(`${key} (${field.environment ?? "env"})`);
            }
          }
        }

        // Save Zotero direct SQLite & Domain preferences alongside folder paths
        const isBbtSource = settings.zotero_source_mode === "bbt";
        const effectiveCollections: string[] = isBbtSource
          ? normalizeZoteroScopeSelection(settings.zotero_selected_collections)
          : v21ExplicitBlankAsAll
            ? ["*"]
            : v21ExplicitKeys.length > 0
              ? v21ExplicitKeys
              : setupScopeEval.explicitAll
                ? ["*"]
                : setupScopeEval.selectedKeys.length > 0
                  ? setupScopeEval.selectedKeys
                  : setupScopeEval.collectionsKnown &&
                      setupSelectableCols.length === 0
                    ? ["*"]
                    : [];
        if (!isBbtSource && effectiveCollections.length === 0) {
          problems.push({
            key: "zotero_selected_collections",
            reason:
              "no confirmed folder scope (detection unknown or empty selection) — refusing to sync",
          });
        }
        const extraKeys: Array<[string, string]> = [
          ["zotero_source_mode", settings.zotero_source_mode || "sqlite"],
          ["domain_mode", settings.domain_mode || "per_collection"],
          ["journal_metrics_mode", settings.journal_metrics_mode || "auto"],
          ["zotero_selected_collections", JSON.stringify(effectiveCollections)],
        ];
        const extraExpectations = extraKeys
          .map(([key, value]) => ({
            key,
            value,
            necessary:
              key === "zotero_selected_collections"
                ? !isBbtSource
                : key === "zotero_source_mode"
                  ? true
                  : key === "domain_mode"
                    ? value !== "per_collection"
                    : value !== "auto",
          }))
          .filter(
            (e) => e.key !== "zotero_selected_collections" || !isBbtSource
          );
        for (const exp of extraExpectations) {
          const existing = listed.fields.find((f) => f.key === exp.key);
          const storedNorm = Array.isArray(existing?.stored_value)
            ? JSON.stringify(existing.stored_value)
            : String(existing?.stored_value ?? "");
          if (!existing && !exp.necessary) continue;
          if (!existing || storedNorm !== exp.value) {
            try {
              await client.configSet(exp.key, exp.value);
            } catch (e) {
              if (!problems.some((p) => p.key === exp.key)) {
                problems.push({
                  key: exp.key,
                  reason: this._formatSetupFailure(e),
                });
              }
            }
          }
        }
        try {
          listed = await client.configList();
          const readback = evaluateZoteroConfigReadback(
            listed.fields,
            extraExpectations
          );
          for (const m of readback.mismatches) {
            if (!problems.some((p) => p.key === m.key)) problems.push(m);
          }
        } catch (e) {
          if (!problems.some((p) => p.key === "zotero_selected_collections")) {
            problems.push({
              key: "zotero_selected_collections",
              reason: `config readback failed: ${this._formatSetupFailure(e)}`,
            });
          }
        }

        if (problems.length > 0) {
          this._setupOperation = "failed";
          this._setupPhase = "idle";
          this._setupFeedback = t("setup_library_config_failed");
          this._setupFailureDetail = this._formatConfigFailures(problems);
          this.display();
          return;
        }

        if (
          settings.zotero_source_mode !== sourceAtApply ||
          (settings.zotero_data_dir || "").trim() !== effectiveZoteroDir ||
          !zoteroScopeSelectionsEqual(
            selectedAtApply,
            settings.zotero_selected_collections
          )
        ) {
          throw new Error(t("library_apply_before_sync"));
        }
        if (!isBbtSource)
          settings.zotero_selected_collections = effectiveCollections;
        libraryConfigured = true;
        this._libraryConfigDraftDirty = false;
        applyPathConfigFromList(this.plugin.settings, listed.fields);

        // Configuration alone cannot make the library ready: `sync` builds the
        // canonical index from Zotero. Always run it — avoid firing a pre-sync
        // probe that races with sync and wipes the DOM mid-transition.
        this._setupOperation = "running";
        this._setupPhase = "syncing";
        const syncStartedAt = Date.now();
        const initialLive = this.plugin?.getLiveTaskSummary?.("sync");
        const envOverrideSuffix =
          envOverridden.length > 0
            ? ` · ${t("setup_library_config_env_override").replace("{keys}", envOverridden.join(", "))}`
            : "";
        this._setupFeedback =
          (initialLive?.phaseText
            ? `${initialLive.phaseText} (0s)`
            : `${t("setup_library_syncing")} (0s)`) + envOverrideSuffix;
        this._scheduleDisplay();
        const syncTicker = setInterval(() => {
          if (this._setupOperation !== "running") return;
          const elapsedSec = Math.max(
            1,
            Math.floor((Date.now() - syncStartedAt) / 1000)
          );
          const live = this.plugin?.getLiveTaskSummary?.("sync");
          const label = live?.phaseText || t("setup_library_syncing");
          this._setupFeedback = `${label} (${elapsedSec}s)`;
          if (elapsedSec % 2 === 0) {
            this._patchV21ZoteroSyncStatusInPlace();
            this.refreshTaskProgress();
          }
        }, 1000);
        try {
          const syncResult = await this.getClient().sync();
          if (syncResult?.ok === false)
            throw new Error(t("setup_library_sync_failed"));
        } catch (error) {
          console.error("PaperForge library sync failed:", error);
          this._setupOperation = "failed";
          this._setupPhase = "idle";
          this._setupFeedback = t("setup_library_sync_failed");
          const msg = this._formatSetupFailure(error);
          if (msg) this._setupFailureDetail = msg;
          this.display();
          return;
        } finally {
          clearInterval(syncTicker);
        }
        // G-P1-7: Immediately refresh the Base snapshot & broadcast state change
        // so Companion Sidebar updates from 0 文献 → N 文献 without reload.
        const pluginCtl = this.plugin as unknown as {
          refreshBaseSnapshot?: (changedKeys?: string[]) => Promise<unknown>;
          _emitStateChanged?: () => void;
          refreshUpgradePlan?: () => Promise<unknown>;
        };
        const postSyncCli = this.getClient();
        postSyncCli.invalidateCache?.();
        invalidateV21ClientCaches(postSyncCli, "all");
        await pluginCtl.refreshBaseSnapshot?.([]).catch(() => undefined);
        pluginCtl._emitStateChanged?.();

        this._setupOperation = "running";
        this._setupFeedback =
          getActiveLang(this.app) === "zh"
            ? "同步完成，正在确认文献库状态…"
            : "Sync finished — verifying library readiness…";
        this._scheduleDisplay();
        const probeEnv = await this._waitForVerifiedLibraryProbe();
        const isZhReady = getActiveLang(this.app) === "zh";
        const rawPaperCount = probeEnv?.details?.["paper_count"];
        const paperCount =
          typeof rawPaperCount === "number" ? rawPaperCount : null;
        const verifiedReady = Boolean(
          probeEnv &&
          isValidEnvelope(probeEnv, "library") &&
          isReadyEnvelope(probeEnv) &&
          probeEnv.user_state === "ready"
        );
        if (!verifiedReady || paperCount === 0) {
          this._setupOperation = "failed";
          this._setupPhase = "idle";
          this._setupFeedback = !probeEnv
            ? isZhReady
              ? "同步已完成，但未能在时限内验证文献库状态，尚未标记为完成。请稍后在文献库模块查看状态或重试。"
              : "Sync finished, but library readiness could not be verified in time, so setup was not marked complete. Check the Library module status or retry."
            : paperCount === 0 && verifiedReady
              ? isZhReady
                ? "同步完成，但当前保存范围内没有文献（0 篇），尚未标记为完成。请更换文件夹范围或导入整个文库后重新保存同步。"
                : "Sync finished, but the saved scope contains no papers (0), so setup was not marked complete. Change the folder scope or import the entire library, then save & sync again."
              : isZhReady
                ? "同步已完成，但文献库尚未就绪，尚未标记为完成。请查看下方原因并重试保存同步。"
                : "Sync finished, but the library is not ready yet, so setup was not marked complete. See the reason below and retry Save & Sync.";
          const detail = probeEnv
            ? `${probeEnv.reason.code}: ${probeEnv.reason.text}` +
              (paperCount !== null ? ` · paper_count=${paperCount}` : "")
            : "library probe timed out after 30s";
          this._setupFailureDetail =
            detail.length > 400 ? `${detail.slice(0, 400)}…` : detail;
          this.display();
          return;
        }
        this._setupOperation = "idle";
        this._setupPhase = "idle";
        this._setupFeedback = isZhReady
          ? `同步完成，文献库已就绪${paperCount === null ? "" : `（${paperCount} 篇）`}。`
          : `Sync complete. Library ready${paperCount === null ? "" : ` (${paperCount} papers)`}.`;
        if (opts?.autoCompleteOnSuccess || opts?.stayInPlace) {
          const wasSetupComplete =
            this.plugin.settings._setup_complete === true;
          this.plugin.settings._setup_complete = true;
          await this.plugin.saveSettings();
          if (!wasSetupComplete) {
            (
              this.plugin as unknown as {
                maybeShowFirstRunOnboardingGuide?: () => void;
              }
            ).maybeShowFirstRunOnboardingGuide?.();
          }
        }
        if (opts?.stayInV21Tab) {
          this.activeTab = "zotero";
        } else if (opts?.stayInPlace) {
          this.activeTab = "module-detail";
          this._selectedDetailModule = "library";
        } else if (opts?.autoCompleteOnSuccess) {
          this._showPostSetupLanding = true;
          this.activeTab = "overview";
        }
        await pluginCtl.refreshBaseSnapshot?.([]).catch(() => undefined);
        pluginCtl._emitStateChanged?.();
        await pluginCtl.refreshUpgradePlan?.().catch(() => undefined);
        this.display();
      } catch (error) {
        if (!setupClientOwnsFailure) {
          traceConsoleError({
            op: "library.setup",
            stage: "local",
            code: "backend_error",
            exitCode: null,
          });
        }
        this._setupOperation = "failed";
        this._setupPhase = "idle";
        this._setupFeedback = t(
          libraryConfigured
            ? "setup_library_refresh_failed"
            : "setup_library_config_failed"
        );
        const detail = this._formatSetupFailure(error);
        if (detail) this._setupFailureDetail = detail;
        this.display();
      }
    })();
  }

  /** Post-sync landing card surfaced after Express Setup finishes (works in production builds). */
  private _renderPostSetupDataCard(containerEl: HTMLElement): void {
    const facts = this._libraryLandingFacts();
    const dataCard = containerEl.createDiv({
      cls: "pf-setup-first-index-card",
      attr: { "data-pf-testid": "setup-data-card" },
    });
    dataCard.createEl("div", {
      cls: "pf-setup-first-index-title",
      text: t("setup_data_title"),
    });
    const countsText =
      facts.imported !== null &&
      facts.pdfReadable !== null &&
      facts.pdfMissing !== null
        ? t("setup_data_counts")
            .replace("{imported}", String(facts.imported))
            .replace("{pdf}", String(facts.pdfReadable))
            .replace("{missing}", String(facts.pdfMissing))
        : facts.imported !== null
          ? t("setup_data_counts_partial").replace(
              "{imported}",
              String(facts.imported)
            )
          : null;
    dataCard.createEl("p", {
      cls: "pf-setup-first-index-desc",
      text: countsText
        ? `${countsText} ${t("setup_data_body")}`
        : t("setup_data_body"),
    });
    const actions = dataCard.createDiv({ cls: "pf-setup-nav" });
    renderActionButton(actions, {
      label: t("dt_btn_open_library"),
      onClick: () => {
        const host = this.plugin as unknown as {
          openLiteratureBase?: () => Promise<void>;
        };
        void host.openLiteratureBase?.();
      },
    });
    if (facts.firstPdfKey) {
      renderActionButton(actions, {
        label: t("setup_data_open_first_pdf"),
        variant: "secondary",
        onClick: () => {
          const host = this.plugin as unknown as {
            openPaperSplitReading?: (key: string) => Promise<void>;
          };
          void host.openPaperSplitReading?.(facts.firstPdfKey as string);
        },
      });
    }
    const dismissBtn = actions.createEl("button", {
      cls: "pf-btn pf-btn-ghost",
      text: t("base_missing_pdf_dismiss"),
      attr: {
        type: "button",
        "data-pf-testid": "setup-data-card-dismiss",
      },
    });
    dismissBtn.addEventListener("click", () => {
      this._showPostSetupLanding = false;
      dataCard.remove();
    });
  }

  /** Render the serene Overview tab (Decision-Tree Hero + 1-line module directory). */
  _renderOverviewTab(containerEl: HTMLElement) {
    const vaultPath = this._getVaultBasePath();
    if (!this.plugin.settings.vault_path) {
      this.plugin.settings.vault_path = vaultPath;
      this._debouncedSave();
    }
    if (this._showPostSetupLanding) {
      this._renderPostSetupDataCard(containerEl);
    }

    // Coalesce startup checks into ONE background refresh without flashing cached cards to "Checking...".
    let hasNeverProbed = false;
    for (const mod of CAPABILITY_MODULES) {
      if (mod === "maintenance") continue;
      const env = this._capabilityState?.[mod];
      if (!env) continue;
      if (
        env.capability_state === "unknown" &&
        env.updated_at === new Date(0).toISOString()
      ) {
        hasNeverProbed = true;
      }
    }
    const clientObj =
      typeof (this.plugin as unknown as { getClient?: unknown })?.getClient ===
      "function"
        ? (
            this.plugin as unknown as {
              getClient: () => { probeAll?: unknown };
            }
          ).getClient()
        : null;
    if (
      clientObj &&
      typeof clientObj.probeAll === "function" &&
      this._probing.size === 0 &&
      !this._silentRevalidating &&
      ((hasNeverProbed && this._overviewAutoProbeAttempts < 3) ||
        (!this._overviewAutoProbedThisSession &&
          this._staleModulesNeedingSilentRefresh.size > 0))
    ) {
      this._overviewAutoProbedThisSession = true;
      this._overviewAutoProbeAttempts += 1;
      this._staleModulesNeedingSilentRefresh.clear();
      this._refreshAllReadModels({ silent: !hasNeverProbed });
    }

    // ── Ensure Veteran Vault Upgrade Plan is fetched even if startup missed it ──
    const cachedUpgradePlan =
      typeof this.plugin.getUpgradePlanCache === "function"
        ? this.plugin.getUpgradePlanCache()
        : null;
    const runtimeBusy =
      Boolean(this.plugin.isRuntimeUpdating?.()) ||
      Boolean(this.plugin.isDaemonUpdating?.());
    if (
      !cachedUpgradePlan &&
      !this._upgradePlanRequestedThisSession &&
      !runtimeBusy &&
      typeof this.plugin.refreshUpgradePlan === "function"
    ) {
      this._upgradePlanRequestedThisSession = true;
      void this.plugin
        .refreshUpgradePlan()
        .then((plan: unknown) => {
          if (plan && !this._displayInProgress) {
            this.display();
          }
        })
        .catch(() => undefined);
    }

    // ── Serene Control Center (Decision-Tree Hero + Compact Navigation Rows) ──
    this._renderControlCenter(containerEl);
  }

  /** Safe vault base path extraction. */
  private _getVaultBasePath(): string {
    const adapter: unknown = this.app.vault.adapter;
    if (adapter && typeof adapter === "object" && "basePath" in adapter) {
      const bp: unknown = (adapter as Record<string, unknown>).basePath;
      return typeof bp === "string" ? bp : "";
    }
    return "";
  }

  private _refreshRuntimeStatus(force = false): void {
    const expectedVersion = this.plugin.manifest.version;
    if (
      this._runtimeStatusLoading ||
      (!force && this._runtimeStatusVersion === expectedVersion)
    ) {
      return;
    }
    this._runtimeStatusVersion = expectedVersion;
    this._runtimeStatus = null;
    this._runtimeStatusError = null;
    if (!this._isNativeEngineReady()) {
      const env = this._capabilityState?.installation;
      if (
        env &&
        env.user_state === "ready" &&
        env.activity_state !== "running"
      ) {
        this._capabilityState = this._capabilityState ?? {};
        this._capabilityState.installation = this._setupRequiredEnvelope();
      }
      return;
    }

    const daemonVer =
      this._kernelStateCache?.engine_capabilities?.daemon?.version ||
      expectedVersion;
    this._runtimeStatus = {
      schema_version: 1,
      runtime_ready: true,
      runtime_state: "ready",
      version_matches_expected: true,
      paperforge_version: daemonVer,
      vector_ready: Boolean(
        this._kernelStateCache?.engine_capabilities?.embed?.available
      ),
    } as unknown as RuntimeStatus;
  }

  private _minEngineVersion(): string | undefined {
    return resolveMinEngineVersion(this.plugin?.manifest);
  }

  /** Fast-path transition invoked by main.ts when daemon task.updated reports terminal state. */
  onDaemonRuntimeJobFinished(
    _status: "succeeded" | "failed" | "cancelled" | boolean,
    _errorDetail?: string
  ): void {
    this._refreshRuntimeStatus(true);
    this.refreshIfOpen();
  }

  /** Refresh Settings view after native daemon binary hot-swap completes. */
  onDaemonSwapFinished(): void {
    this._refreshRuntimeStatus(true);
    this.display();
  }

  /** Trigger download/repair of the native Rust paperforge-daemon engine. */
  private _downloadNativeEngine(opts?: { autoContinueSetup?: boolean }): void {
    if (this._nativeEngineDownloading || this.plugin?.isDaemonUpdating?.()) {
      return;
    }
    const host = this.plugin as unknown as {
      grantEngineDownloadConsent?: (o?: {
        triggerDownload?: boolean;
        proxyUrl?: string;
      }) => Promise<string | null>;
    };
    const proxyUrl = this._setupProxyUrl.trim() || undefined;
    this._nativeEngineDownloading = true;
    this._setupOperation = "running";
    this._setupPhase = "installing_engine";
    this._setupFeedback = null;
    this._setupFailureDetail = null;
    this.display();
    void (async () => {
      try {
        const bin =
          typeof host.grantEngineDownloadConsent === "function"
            ? await host.grantEngineDownloadConsent({
                triggerDownload: true,
                ...(proxyUrl ? { proxyUrl } : {}),
              })
            : null;
        this._nativeEngineDownloading = false;
        this._setupPhase = "idle";
        if (bin || this._isNativeEngineReady()) {
          this._setupOperation = "idle";
          this._refreshRuntimeStatus(true);
          this._refreshAllModules();
          pfNotify(this, t("runtime_install_complete"));
          if (opts?.autoContinueSetup) {
            this._applyLibraryConfiguration({ autoCompleteOnSuccess: true });
          } else {
            this.display();
          }
        } else {
          this._setupOperation = "failed";
          this._setupFeedback = t("runtime_installer_failed").replace(
            "{error}",
            getLastNativeDaemonError() || "native engine binary unavailable"
          );
          this.display();
        }
      } catch (err: unknown) {
        this._nativeEngineDownloading = false;
        this._setupPhase = "idle";
        this._setupOperation = "failed";
        const detail = err instanceof Error ? err.message : String(err);
        this._setupFeedback = t("runtime_installer_failed").replace(
          "{error}",
          detail
        );
        pfNotify(this, this._setupFeedback);
        this.display();
      }
    })();
  }

  isRuntimeInstallPollingActive(): boolean {
    return this._nativeEngineDownloading;
  }

  /** Actual library facts for post-sync copy: papers imported (probe), plus
   * readable-PDF / missing-attachment counts from the base snapshot where
   * available, and the first paper key that has a readable PDF. */
  private _libraryLandingFacts(): {
    imported: number | null;
    pdfReadable: number | null;
    pdfMissing: number | null;
    firstPdfKey: string | null;
  } {
    const details = this._capabilityState?.library?.details as
      | Record<string, unknown>
      | undefined;
    const probeImported =
      typeof details?.paper_count === "number" ? details.paper_count : null;
    const host = this.plugin as unknown as {
      getBaseSnapshotCache?: () => {
        rows?: Record<
          string,
          { has_pdf?: boolean; index_status?: string; ocr_status?: string }
        >;
      } | null;
    };
    const rows = host.getBaseSnapshotCache?.()?.rows;
    const entries = rows ? Object.entries(rows) : null;
    if (!entries || entries.length === 0) {
      return {
        imported: probeImported,
        pdfReadable: null,
        pdfMissing: null,
        firstPdfKey: null,
      };
    }
    let pdfReadable = 0;
    let firstPdfKey: string | null = null;
    for (const [key, row] of entries) {
      if (!isPaperMissingPdf(row)) {
        pdfReadable += 1;
        if (!firstPdfKey) firstPdfKey = key;
      }
    }
    return {
      imported: probeImported ?? entries.length,
      pdfReadable,
      pdfMissing: entries.length - pdfReadable,
      firstPdfKey,
    };
  }

  /** Render Foundation with the shared module-detail shell. */
  _renderInstallationDetail(
    containerEl: HTMLElement,
    opts?: InlineRenderOpts
  ): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    const nativeReady = this._isNativeEngineReady();
    if (
      !nativeReady &&
      this._capabilityState?.installation?.user_state === "ready"
    ) {
      this._capabilityState = this._capabilityState ?? {};
      this._capabilityState.installation = this._setupRequiredEnvelope();
    }
    if (!opts?.inline) {
      this._renderModuleDetailShell(containerEl, "installation", false);
    }
    const env =
      this._capabilityState?.installation ??
      createUnknownEnvelope("installation");
    const body = containerEl.createDiv({ cls: "pf-module-body" });
    new Setting(body).setName(t("md_foundation_overview")).setHeading();
    this._refreshRuntimeStatus();
    const runtime = this._runtimeStatus;
    const runtimeReady = nativeReady || runtime?.runtime_ready === true;
    body.createEl("p", {
      text: runtimeReady
        ? t("md_foundation_ready")
        : (this._runtimeStatusError ??
          this._getModuleConsequence("installation", env)),
      cls: runtimeReady ? "pf-status-ok" : "setting-item-description",
    });

    // ── Comprehensive checks ──
    const checks = body.createDiv({ cls: "pf-config" });

    const addCheck = (
      key: string,
      status: string,
      value: string,
      statusClass: string
    ) => {
      const row = checks.createDiv({ cls: "pf-config-row" });
      row.createEl("span", { cls: "pf-config-key", text: key });
      const right = row.createDiv({ cls: "pf-config-right" });
      right.createEl("span", { cls: statusClass, text: status });
      right.createEl("span", { cls: "pf-config-value", text: value });
    };

    // Version
    addCheck(
      t("foundation_version"),
      t("cc_badge_ready") || "Ready",
      this.plugin.manifest.version,
      "pf-status-ok"
    );

    const runtimeLabel = this._nativeEngineDownloading
      ? t("runtime_installing")
      : runtimeReady
        ? this._kernelStateCache?.engine_capabilities?.daemon?.version ||
          this.plugin.manifest.version
        : t("runtime_status_not_installed");
    addCheck(
      t("foundation_python"),
      runtimeReady
        ? t("cc_badge_ready") || "Ready"
        : this._nativeEngineDownloading
          ? t("cc_badge_checking") || "Checking"
          : t("cc_badge_setup_required") || "Setup Required",
      runtimeLabel,
      runtimeReady
        ? "pf-status-ok"
        : this._nativeEngineDownloading
          ? "pf-status-checking"
          : "pf-status-warn"
    );

    const vp = this._getVaultBasePath();
    // Vault structure
    const sysDirRaw = this.plugin.settings.system_dir || "System";
    const sysLeaf = sysDirRaw
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop();
    const systemDir =
      sysLeaf === ".paperforge"
        ? path.join(vp, sysDirRaw)
        : path.join(vp, sysDirRaw, "PaperForge");
    const systemDisplayPath =
      sysLeaf === ".paperforge"
        ? sysDirRaw
        : `${sysDirRaw.replace(/[\\/]+$/, "")}/PaperForge`;
    const hasSystem = fs.existsSync(systemDir);
    addCheck(
      t("foundation_vault_structure"),
      hasSystem
        ? t("cc_badge_ready") || "Ready"
        : t("cc_badge_setup_required") || "Setup Required",
      hasSystem ? systemDisplayPath : t("foundation_vault_missing"),
      hasSystem ? "pf-status-ok" : "pf-status-error"
    );

    // Zotero data dir
    const hasZotero =
      this.plugin.settings.zotero_data_dir &&
      fs.existsSync(this.plugin.settings.zotero_data_dir);
    addCheck(
      t("foundation_zotero"),
      hasZotero
        ? t("cc_badge_ready") || "Ready"
        : t("cc_badge_setup_required") || "Setup Required",
      hasZotero
        ? this.plugin.settings.zotero_data_dir
        : t("foundation_zotero_missing"),
      hasZotero ? "pf-status-ok" : "pf-status-error"
    );

    // API keys — optional services use calm neutral pills (never false-red errors)
    const isZhFound = getActiveLang(this.app) === "zh";
    const hasPaddle = !!this.plugin.settings._paddleocr_configured;
    const hasOpenai = !!this.plugin.settings._vector_db_configured;
    const isLocalEmbed =
      Boolean(this.plugin.settings.local_embedding_enabled) &&
      (this.plugin.settings.vector_db_provider_type || "").toLowerCase() ===
        "onnx_local";
    addCheck(
      t("foundation_paddle_key"),
      hasPaddle
        ? t("config_configured") || "Configured"
        : isZhFound
          ? "可选"
          : "Optional",
      hasPaddle
        ? t("config_configured")
        : isZhFound
          ? "可选 · 仅用于云端 PDF 版面与图表解析"
          : "Optional — only needed for cloud PDF layout & figure parsing",
      hasPaddle ? "pf-status-ok" : "pf-status-muted"
    );
    addCheck(
      t("foundation_openai_key"),
      hasOpenai || isLocalEmbed
        ? isLocalEmbed && !hasOpenai
          ? t("cc_badge_ready") || "Ready"
          : t("config_configured") || "Configured"
        : isZhFound
          ? "可选"
          : "Optional",
      hasOpenai
        ? t("config_configured")
        : isLocalEmbed
          ? t("local_embed_api_key_local_na")
          : isZhFound
            ? "可选 · 可免费开启本地离线语义检索或配置云端 API"
            : "Optional — enable free local semantic search or add a cloud key",
      hasOpenai || isLocalEmbed ? "pf-status-ok" : "pf-status-muted"
    );

    // #173 corrective: explicit SecretStorage → keyring migration bridge.
    let legacyStorage:
      | { getSecret?: (id: string) => Promise<string | null> }
      | undefined;
    try {
      legacyStorage = (
        this.app as unknown as {
          secretStorage?: {
            getSecret?: (id: string) => Promise<string | null>;
          };
        }
      )?.secretStorage;
    } catch {
      legacyStorage = undefined;
    }
    if (legacyStorage && typeof legacyStorage.getSecret === "function") {
      const migrateRow = checks.createDiv({
        cls: "pf-config-row pf-is-hidden",
        attr: { "data-pf-testid": "foundation-legacy-migrate-row" },
      });
      migrateRow.createEl("span", {
        cls: "pf-config-key",
        text: isZhFound
          ? "迁移旧版本保存的密钥"
          : "Import saved keys from older version",
      });
      const migrateRight = migrateRow.createDiv({ cls: "pf-config-right" });
      const migrateBtn = migrateRight.createEl("button", {
        cls: "paperforge-refresh-btn",
        text: t("foundation_migrate_btn"),
      });
      migrateBtn.title = t("foundation_migrate_hint");
      migrateBtn.onclick = () => this._migrateLegacyCredentials(migrateBtn);
      void (async () => {
        try {
          const embedIds = await legacyEmbeddingSecretIds(
            this.plugin.settings.vector_db_api_base ?? "",
            this.plugin.settings.vector_db_api_model ?? ""
          );
          const candidateIds = ["paddleocr-api-key", ...embedIds];
          for (const id of candidateIds) {
            const val = await legacyStorage.getSecret?.(id);
            if (typeof val === "string" && val.trim().length > 0) {
              if (migrateRow.isConnected) {
                migrateRow.classList.remove("pf-is-hidden");
              }
              break;
            }
          }
        } catch {
          // No legacy keys detectable; keep row hidden.
        }
      })();
    }

    if (!runtimeReady) {
      if (this._nativeEngineDownloading) {
        body.createEl("p", {
          cls: "pf-setup-status",
          text: t("runtime_installing"),
        });
      } else {
        renderActionButton(body, {
          label: t("runtime_install_btn"),
          onClick: () => this._downloadNativeEngine(),
        });
      }
      body.createEl("p", {
        text: t("runtime_next_step_hint"),
        cls: "setting-item-description",
      });
    } else if (env.user_state !== "ready") {
      new Setting(body)
        .setName(t("foundation_setup"))
        .setDesc(t("foundation_setup_desc"))
        .addButton((btn) =>
          btn
            .setButtonText(t("foundation_setup_btn"))
            .setCta()
            .onClick(() => this._startSetupJourney(1))
        );
    }
  }

  /** Dedicated top-level Storage tab: disk usage, cache/DB cleanup, Trash, and migration maintenance. */
  _renderStorageTab(containerEl: HTMLElement, embeddedInV21 = false): void {
    const wrap = containerEl.createDiv({ cls: "pf-storage-tab" });
    this._renderStorageSection(wrap);

    const maintSlot = wrap.createDiv({ cls: "pf-storage-maint-slot" });
    const renderMaint = (plan: VaultUpgradePlanDto | null) => {
      if (!maintSlot.isConnected) return;
      maintSlot.empty();
      if (
        plan &&
        typeof this.plugin.getClient === "function" &&
        (plan.provenance?.needs_upgrade === true ||
          plan.rollback_available === true ||
          (plan.cleanup_candidates ?? []).some(
            (c) => !String(c.id ?? "").startsWith("cleanup.ocr_page_cache")
          ))
      ) {
        renderStorageMigrationMaintenanceSection(
          maintSlot,
          this.app,
          this.getClient(),
          plan,
          () => {
            void (async () => {
              const refreshed = await this.plugin.refreshUpgradePlan?.({
                full: true,
              });
              renderMaint(
                refreshed ?? this.plugin.getUpgradePlanCache?.() ?? null
              );
            })();
          },
          () => {
            this._openVeteranUpgradeModal();
          }
        );
      }
    };

    const cachedUpgradePlan =
      typeof this.plugin.getUpgradePlanCache === "function"
        ? this.plugin.getUpgradePlanCache()
        : null;
    renderMaint(cachedUpgradePlan);
    if (
      cachedUpgradePlan?.fast_summary === true &&
      !this._storageFullPlanLoading &&
      typeof this.plugin.refreshUpgradePlan === "function"
    ) {
      this._storageFullPlanLoading = true;
      void this.plugin
        .refreshUpgradePlan({ full: true })
        .then(() => {
          if (
            this._isOpen &&
            (this.activeTab === "storage" ||
              this.activeTab === "kernel_storage")
          ) {
            renderMaint(this.plugin.getUpgradePlanCache?.() ?? null);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          this._storageFullPlanLoading = false;
        });
    }

    const reconcileClient =
      typeof this.plugin.getClient === "function" ? this.getClient() : null;
    if (
      process.env.PF_INCLUDE_GALLERY !== "0" &&
      !embeddedInV21 &&
      reconcileClient &&
      typeof reconcileClient.reconcileVault === "function"
    ) {
      const isZhReconcile = getActiveLang(this.app) === "zh";
      const reconcileSection = wrap.createDiv({
        cls: "pf-upgrade-maint-section",
        attr: { "data-pf-testid": "reconcile-local-cache-section" },
      });
      new Setting(reconcileSection)
        .setName(
          isZhReconcile ? "重建本地索引与视图缓存" : "Rebuild Local Index Cache"
        )
        .setDesc(
          isZhReconcile
            ? "非破坏性同步本地文献索引、衍生索引路径与默认视图模板，绝不修改您的笔记正文、批注或阅读记录。"
            : "Non-destructively reconcile local library index, derived index paths, and canonical Base views without modifying note bodies, annotations, or reading logs."
        )
        .addButton((btn) =>
          btn
            .setButtonText(
              isZhReconcile
                ? "重建本地索引与视图缓存"
                : "Rebuild Local Index Cache"
            )
            .onClick(() => {
              void (async () => {
                btn.setDisabled(true);
                try {
                  await reconcileClient.reconcileVault(true);
                  pfNotify(
                    this,
                    isZhReconcile
                      ? "本地索引与视图缓存已重建完成"
                      : "Local index & view cache rebuilt"
                  );
                  const pluginCtl = this.plugin as unknown as {
                    refreshBaseSnapshot?: () => Promise<unknown>;
                    refreshUpgradePlan?: () => Promise<unknown>;
                  };
                  await pluginCtl
                    .refreshBaseSnapshot?.()
                    .catch(() => undefined);
                  await pluginCtl.refreshUpgradePlan?.().catch(() => undefined);
                } catch (err: unknown) {
                  pfNotify(
                    this,
                    (isZhReconcile
                      ? "重建本地索引失败："
                      : "Index rebuild failed: ") + formatHumanError(err),
                    8000
                  );
                } finally {
                  btn.setDisabled(false);
                }
              })();
            })
        );
    }
  }

  /** Render the Skills inventory for the selected agent platform. */
  private _renderSkillsList(containerEl: HTMLElement): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    const vaultPath = this._getVaultBasePath();
    const selectedPlatform: string =
      this.plugin.settings.agent_platform || "opencode";

    // Skills section
    new Setting(containerEl).setName(t("md_agent_skills")).setHeading();
    const skillsDescEl = containerEl.createEl("div", {
      cls: "paperforge-desc-box",
    });
    skillsDescEl.setText(t("feat_skills_desc"));
    skillsDescEl.createEl("br");
    skillsDescEl.createEl("span", { text: t("feat_skills_system") });

    // Show skills for selected platform (fallback to .agents/skills)
    const primarySkillRel =
      AGENT_PLATFORM_SKILL_DIRS[selectedPlatform] ?? ".agents/skills";
    const primarySkillDir = path.join(vaultPath, primarySkillRel);
    const fallbackSkillDir = path.join(vaultPath, ".agents/skills");
    const skillDir = fs.existsSync(primarySkillDir)
      ? primarySkillDir
      : fs.existsSync(fallbackSkillDir)
        ? fallbackSkillDir
        : primarySkillDir;
    interface SkillEntry {
      name: string;
      desc: string;
      source: string;
      disabled: boolean;
      version: string;
      path: string;
      content: string;
      dirName: string;
    }
    const systemSkills: SkillEntry[] = [];
    const userSkills: SkillEntry[] = [];

    if (fs.existsSync(skillDir)) {
      fs.readdirSync(skillDir, { withFileTypes: true }).forEach((entry) => {
        if (!entry.isDirectory()) return;
        const skillFile = path.join(skillDir, entry.name, "SKILL.md");
        if (!fs.existsSync(skillFile)) return;
        const content = fs.readFileSync(skillFile, "utf-8");
        const nameMatch = content.match(/^name:\s*(.+)$/m);
        const lines = content.split("\n");
        const descIdx = lines.findIndex((l) => /^description:/.test(l));
        let desc = "";
        if (descIdx >= 0) {
          const first = lines[descIdx].match(/^description:\s*(.+)$/);
          if (
            first &&
            first[1] &&
            first[1] !== ">" &&
            first[1] !== "|-" &&
            first[1] !== "|"
          ) {
            desc = first[1].trim();
          } else {
            for (let i = descIdx + 1; i < lines.length; i++) {
              if (/^\s{2,}/.test(lines[i]) || lines[i].trim() === "") {
                desc += lines[i].trim() + " ";
              } else break;
            }
            desc = desc.trim();
          }
        }
        const sourceMatch = content.match(/^source:\s*(.+)$/m);
        const disableMatch = content.match(
          /^disable-model-invocation:\s*(.+)$/m
        );
        const versionMatch = content.match(/^version:\s*(.+)$/m);
        const skill: SkillEntry = {
          name: nameMatch ? nameMatch[1].trim() : entry.name,
          desc,
          source: sourceMatch ? sourceMatch[1].trim() : "user",
          disabled: !!disableMatch && disableMatch[1].trim() === "true",
          version: versionMatch ? versionMatch[1].trim() : "",
          path: skillFile,
          content,
          dirName: entry.name,
        };
        if (skill.source === "paperforge") {
          systemSkills.push(skill);
        } else {
          userSkills.push(skill);
        }
      });
    }

    const skillsBox = containerEl.createEl("div", {
      cls: "paperforge-skills-box",
    });

    const renderCollapsibleSkills = (
      label: string,
      skills: SkillEntry[],
      isSystem: boolean
    ): void => {
      if (skills.length === 0) return;
      const group = skillsBox.createEl("div", {
        cls: "paperforge-skills-group",
      });
      const header = group.createEl("div", {
        cls: "paperforge-skills-collapse-header",
      });
      const content = group.createEl("div", {
        cls: "paperforge-skills-collapse-content",
      });
      const arrow = header.createEl("span", {
        text: "\u25BC",
        cls: "paperforge-skills-arrow",
      });
      header.createDiv({
        text: `${label} (${skills.length})`,
        cls: "paperforge-skills-subheader",
        attr: { role: "heading", "aria-level": "4" },
      });
      skills.forEach((s: SkillEntry) => {
        const nameText = s.name + (s.version ? " v" + s.version : "");
        const sourceLabel = isSystem
          ? " [" + t("skills_system") + "]"
          : " [" + t("skills_user") + "]";
        const descText = s.desc || "";
        const setting = new Setting(content)
          .setName(nameText + sourceLabel)
          .setDesc(descText);
        setting.settingEl.style.opacity = s.disabled ? "0.4" : "1";
        setting.addToggle((toggle) => {
          toggle.setValue(!s.disabled).onChange((value) => {
            const newDisabled = !value;
            const disableMatch = s.content.match(
              /^disable-model-invocation:\s*(.+)$/m
            );
            const newContent = disableMatch
              ? s.content.replace(
                  /^disable-model-invocation:\s*.+$/m,
                  `disable-model-invocation: ${newDisabled}`
                )
              : s.content.replace(
                  /^(---\r?\n)/,
                  `$1disable-model-invocation: ${newDisabled}\n`
                );
            fs.writeFileSync(s.path, newContent, "utf-8");
            s.disabled = newDisabled;
            s.content = newContent;
            setting.settingEl.style.opacity = s.disabled ? "0.4" : "1";
          });
        });
      });
      const stateKey = isSystem ? "system" : "user";
      const collapsed = this._skillsCollapsed[stateKey] || false;
      if (collapsed) {
        content.classList.add("pf-is-hidden");
        arrow.classList.add("pf-chevron-collapsed");
      }
      header.addEventListener("click", () => {
        const nowCollapsed = !content.classList.contains("pf-is-hidden");
        if (nowCollapsed) {
          content.classList.add("pf-is-hidden");
          arrow.classList.remove("pf-chevron-expanded");
          arrow.classList.add("pf-chevron-collapsed");
        } else {
          content.classList.remove("pf-is-hidden");
          arrow.classList.remove("pf-chevron-collapsed");
          arrow.classList.add("pf-chevron-expanded");
        }
        this._skillsCollapsed[stateKey] = content.style.display === "none";
      });
    };

    renderCollapsibleSkills(t("skills_system"), systemSkills, true);
    renderCollapsibleSkills(t("skills_user"), userSkills, false);

    if (systemSkills.length === 0 && userSkills.length === 0) {
      skillsBox.createEl("p", {
        text: t("skills_empty"),
        cls: "setting-item-description",
      });
    }
  }

  /** Re-probe an optional module the first time its detail page renders in
   *  this session; later renders reuse the fresh envelope. */
  private _probeDetailOnce(mod: CapabilityModule): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    if (this._detailProbedThisSession.has(mod)) return;
    this._detailProbedThisSession.add(mod);
    const existing = this._capabilityState?.[mod];
    const hasCachedState =
      Boolean(existing) &&
      existing!.updated_at !== new Date(0).toISOString() &&
      existing!.user_state !== "detection_failed";
    this._probeModule(mod, undefined, { silent: hasCachedState });
  }

  /** Render the Module Detail tab (top-level destination). */
  _renderModuleDetailTab(containerEl: HTMLElement): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    // Default to Installation if no module selected
    if (!this._selectedDetailModule) {
      this._selectedDetailModule = CC_DEFAULT_DETAIL_MODULE;
    }
    if (this._selectedDetailModule === "installation") {
      this._renderInstallationDetail(containerEl);
    } else if (this._selectedDetailModule === "library") {
      this._renderLibraryDetail(containerEl);
    } else if (this._selectedDetailModule === "ocr") {
      this._probeDetailOnce("ocr");
      this._renderOcrDetail(containerEl);
    } else if (this._selectedDetailModule === "memory") {
      this._probeDetailOnce("memory");
      this._renderMemoryDetail(containerEl);
    } else if (this._selectedDetailModule === "agent") {
      this._renderAgentDetail(containerEl);
    } else {
      // Fallback to installation
      this._selectedDetailModule = CC_DEFAULT_DETAIL_MODULE;
      this._renderInstallationDetail(containerEl);
    }
  }

  /** #88: Library module workbench with inline Zotero folder & sync controls. */
  _renderLibraryDetail(
    containerEl: HTMLElement,
    opts?: InlineRenderOpts
  ): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    if (!opts?.inline) {
      this._renderModuleDetailShell(containerEl, "library");
    }
    const env =
      this._capabilityState?.library ?? createUnknownEnvelope("library");
    const isZh = getActiveLang(this.app) === "zh";
    this._maybeAutoDetectZotero();

    const body = containerEl.createDiv({ cls: "pf-module-body" });
    if (this._isVeteranUpgradePending()) {
      const gate = body.createDiv({
        cls: "pf-library-upgrade-gate",
        attr: { "data-pf-testid": "library-veteran-upgrade-gate" },
      });
      gate.createEl("div", {
        cls: "pf-library-upgrade-gate-title",
        text: t("library_veteran_upgrade_title"),
      });
      gate.createEl("div", {
        cls: "pf-library-upgrade-gate-desc",
        text: t("library_veteran_upgrade_desc"),
      });
      renderActionButton(gate, {
        label: t("upgrade_maint_open_upgrade_btn"),
        variant: "primary",
        onClick: () => {
          this._openVeteranUpgradeModal();
        },
      });
    }
    new Setting(body).setName(t("md_library_connection")).setHeading();
    if (env.user_state === "ready") {
      body.createEl("p", {
        text: t("md_library_ready"),
        cls: "pf-status-ok",
      });
    } else if (
      env.user_state !== "checking" &&
      env.user_state !== "not_enabled" &&
      env.reason?.code !== "library.config_missing"
    ) {
      renderErrorAnatomy(body, {
        whatHappened:
          t("cc_module_library") +
          " — " +
          this._getUserStateLabel(env.user_state),
        impact: t("library_problem_impact"),
        nextStep: t("problem_use_action"),
        impactLabel: t("problem_impact"),
        nextLabel: t("problem_next"),
        copyLabel: t("problem_copy"),
        onCopyDiagnostic: () => this._buildAndCopyDiagnostic(),
      });
    }

    const facts = body.createDiv({ cls: "pf-module-facts" });
    // Ticket 06: sync state + corpus/orphan counts are Python probe facts —
    // no client-side database scans.
    const paperCount = (env.details as Record<string, unknown> | undefined)?.[
      "paper_count"
    ];
    const corpus = facts.createDiv({ cls: "pf-module-fact" });
    corpus.createEl("span", { text: t("md_library_corpus") });
    corpus.createEl("span", {
      text:
        typeof paperCount === "number"
          ? String(paperCount)
          : t("metric_not_available"),
    });
    const orphanCount = (
      this._capabilityState?.maintenance as
        | { orphan?: { count?: number } }
        | undefined
    )?.orphan?.count;
    const orphanRow = facts.createDiv({ cls: "pf-module-fact" });
    orphanRow.createEl("span", { text: t("md_library_orphans") });
    orphanRow.createEl("span", {
      text:
        typeof orphanCount === "number"
          ? String(orphanCount)
          : t("metric_not_available"),
    });
    const lastSync = facts.createDiv({ cls: "pf-module-fact" });
    lastSync.createEl("span", { text: t("md_library_last_sync") });
    lastSync.createEl("span", {
      text: this.plugin._lastSyncTime || t("metric_not_available"),
    });

    // ── Inline Zotero Directory & Folder Scope Card (flat, zero nested wizard) ──
    const settings = this.plugin.settings;
    const inlineCard = body.createDiv({
      cls: "pf-lib-inline-card",
      attr: { "data-pf-testid": "library-inline-config" },
    });
    inlineCard.createDiv({
      cls: "pf-lib-inline-title",
      text: t("library_zotero_folder_heading"),
      attr: { role: "heading", "aria-level": "3" },
    });

    if (this._setupFeedback) {
      inlineCard.createEl("p", {
        cls:
          this._setupOperation === "failed" ? "pf-setup-warn" : "pf-setup-ok",
        text: this._setupFeedback,
        attr: { "data-pf-sync-feedback": "" },
      });
    }
    if (this._setupOperation === "failed" && this._setupFailureDetail) {
      inlineCard.createEl("p", {
        cls: "pf-setup-failure-detail",
        text: this._setupFailureDetail,
      });
    }

    const pathRow = inlineCard.createDiv({ cls: "pf-setup-path-row" });
    const zInput = pathRow.createEl("input", {
      cls: "pf-setup-input",
      attr: {
        type: "text",
        placeholder: t("setup_step_zotero_placeholder"),
        "data-pf-testid": "library-zotero-dir-input",
      },
    }) as HTMLInputElement;
    zInput.value =
      settings.zotero_data_dir ||
      (this._zoteroDetectData?.found
        ? this._zoteroDetectData.zotero_dir || ""
        : "");
    const applyZDir = (dir: string) => {
      this._libraryConfigDraftDirty = true;
      settings.zotero_data_dir = dir.trim();
      zInput.value = settings.zotero_data_dir;
      void this.plugin.saveSettings();
      this._maybeAutoDetectZotero(true);
      this.display();
    };
    zInput.addEventListener("change", () => applyZDir(zInput.value));
    pathRow
      .createEl("button", {
        cls: "pf-btn pf-btn-secondary",
        text: t("setup_zotero_browse"),
        attr: { type: "button" },
      })
      .addEventListener("click", () => {
        void this._pickFolderPath(inlineCard).then((picked) => {
          if (picked) applyZDir(picked);
        });
      });
    const rescanBtn = pathRow.createEl("button", {
      cls: "pf-btn pf-btn-secondary",
      text: t("library_folders_retry"),
      attr: { type: "button", "data-pf-testid": "library-rescan-zotero" },
    }) as HTMLButtonElement;
    rescanBtn.disabled = this._zoteroDetectBusy;
    rescanBtn.addEventListener("click", () => {
      this._maybeAutoDetectZotero(true);
      this.display();
    });

    const allCols = this._zoteroDetectData?.collections ?? [];
    const topCols = allCols.filter((c) => c.top_level !== false);
    const listCols = topCols.length > 0 ? topCols : allCols;
    const totalDetected = this._zoteroDetectData?.total_papers ?? 0;
    const useLegacyBbt = settings.zotero_source_mode === "bbt";

    if (!useLegacyBbt) {
      if (listCols.length > 0) {
        this._renderZoteroFolderScopeBox(inlineCard, {
          isZh,
          totalPapers: totalDetected,
          collections: listCols,
          settings,
          onScopeChange: () => {
            saveBtn.disabled =
              this._setupOperation === "running" ||
              evaluateZoteroImportScope({
                totalPapers: totalDetected,
                collections: listCols,
                selected: settings.zotero_selected_collections,
                collectionsKnown: this._zoteroCollectionsKnown(),
              }).requiresFolderChoice;
            syncNowBtn.disabled =
              this._setupOperation === "running" ||
              this._libraryConfigDraftDirty;
            draftNoteEl.style.display = this._libraryConfigDraftDirty
              ? ""
              : "none";
          },
        });
      } else if (this._zoteroDetectBusy) {
        inlineCard.createEl("p", {
          cls: "setting-item-description",
          text: t("settings_zotero_scanning_cols"),
        });
      } else {
        const emptyRow = inlineCard.createDiv({
          cls: "pf-lib-detect-empty-row",
          attr: { "data-pf-testid": "library-detect-empty" },
        });
        emptyRow.createEl("span", {
          cls: this._zoteroDetectError
            ? "pf-setup-warn"
            : "setting-item-description",
          text:
            (this._zoteroDetectError
              ? t("library_folders_detect_error").replace(
                  "{err}",
                  this._zoteroDetectError
                )
              : t("settings_zotero_sync_all_hint")) +
            this._retainedZoteroScopeNote(isZh),
        });
        const retryBtn = emptyRow.createEl("button", {
          cls: "pf-btn pf-btn-secondary",
          text: t("library_folders_retry"),
          attr: { type: "button", "data-pf-testid": "zotero-detect-retry-btn" },
        });
        retryBtn.addEventListener("click", () => {
          this._maybeAutoDetectZotero(true);
          this.display();
        });
      }

      const modeGrid = inlineCard.createDiv({
        cls: "pf-mode-choice-grid pf-lib-inline-mode-grid",
      });
      const curMode =
        settings.domain_mode === "unified" ? "unified" : "per_collection";
      const modeOpts: Array<{
        id: "per_collection" | "unified";
        title: string;
        desc: string;
      }> = [
        {
          id: "per_collection",
          title: isZh ? "按 Zotero 顶级文件夹分专题" : "Group by top folders",
          desc: isZh
            ? "每个顶级文件夹对应一个专题分区"
            : "Each top collection maps to a topic zone",
        },
        {
          id: "unified",
          title: isZh
            ? "全部放一起 + Base 筛选"
            : "Unified folder + Base filters",
          desc: isZh
            ? "不拆分子文件夹，在总表直接筛选"
            : "All papers in one folder, slice in Base",
        },
      ];
      const modeBtns: HTMLButtonElement[] = [];
      for (const opt of modeOpts) {
        const card = modeGrid.createEl("button", {
          cls: `pf-mode-choice-card${curMode === opt.id ? " is-selected" : ""}`,
          attr: { type: "button" },
        });
        modeBtns.push(card);
        card.createEl("span", { cls: "pf-mode-choice-title", text: opt.title });
        card.createEl("span", { cls: "pf-mode-choice-desc", text: opt.desc });
        card.addEventListener("click", () => {
          settings.domain_mode = opt.id;
          settings.zotero_source_mode = "sqlite";
          for (const b of modeBtns) b.classList.remove("is-selected");
          card.classList.add("is-selected");
          void this.plugin.saveSettings();
        });
      }
    }

    const actionRow = inlineCard.createDiv({ cls: "pf-lib-inline-actions" });
    const saveBtn = actionRow.createEl("button", {
      cls: "pf-btn pf-btn-primary",
      text:
        this._setupOperation === "running"
          ? t("setup_library_syncing")
          : t("library_save_and_sync"),
      attr: { type: "button", "data-pf-testid": "library-save-sync-btn" },
    }) as HTMLButtonElement;
    const scopeCheck = evaluateZoteroImportScope({
      totalPapers: totalDetected,
      collections: listCols,
      selected: settings.zotero_selected_collections,
      collectionsKnown: this._zoteroCollectionsKnown(),
    });
    saveBtn.disabled =
      this._setupOperation === "running" ||
      (!useLegacyBbt && scopeCheck.requiresFolderChoice);
    saveBtn.addEventListener("click", () => {
      this._applyLibraryConfiguration({
        autoCompleteOnSuccess: true,
        stayInPlace: true,
      });
    });

    const syncNowBtn = actionRow.createEl("button", {
      cls: "pf-btn pf-btn-secondary",
      text: t("library_sync_now"),
      attr: { type: "button", "data-pf-testid": "library-sync-now-btn" },
    }) as HTMLButtonElement;
    syncNowBtn.disabled =
      this._setupOperation === "running" || this._libraryConfigDraftDirty;
    const draftNoteText = isZh
      ? "文件夹选择已修改但尚未应用，「立即同步」已禁用（它只会同步上次保存的范围）。请点击上方「保存并同步」应用这次选择。"
      : "Folder selection changed but not applied yet, so Sync now is disabled (it would sync the previously saved scope). Use Save & Sync above to apply this selection.";
    if (this._libraryConfigDraftDirty && !useLegacyBbt) {
      syncNowBtn.title = draftNoteText;
    }
    const draftNoteEl = inlineCard.createEl("p", {
      cls: "pf-setup-warn",
      text: draftNoteText,
      attr: { "data-pf-testid": "library-sync-now-blocked-note" },
    });
    draftNoteEl.style.display =
      this._libraryConfigDraftDirty && !useLegacyBbt ? "" : "none";
    syncNowBtn.addEventListener("click", () => {
      this._runManualSync();
    });

    const advDetails = inlineCard.createEl("details", {
      cls: "pf-adv-inline-details",
    });
    advDetails.createEl("summary", { text: t("library_advanced_folders") });
    const advBody = advDetails.createDiv({ cls: "pf-setup-folder-grid" });
    for (const [key, labelKey, fallback] of [
      ["literature_dir", "dir_notes", "Literature"],
      ["resources_dir", "dir_resources", "Resources"],
      ["base_dir", "dir_base", "Bases"],
      ["system_dir", "dir_system", ".paperforge"],
    ] as const) {
      const f = advBody.createDiv({ cls: "pf-setup-field" });
      f.createEl("label", { text: t(labelKey) });
      const inp = f.createEl("input", {
        cls: "pf-setup-input",
        attr: { type: "text", placeholder: fallback },
      }) as HTMLInputElement;
      inp.value = String(
        (settings as unknown as Record<string, unknown>)[key] || fallback
      );
      inp.addEventListener("change", () => {
        (settings as unknown as Record<string, unknown>)[key] =
          inp.value.trim() || fallback;
        void this.plugin.saveSettings();
      });
    }
    const bbtBtn = advDetails.createEl("button", {
      cls: "pf-btn pf-btn-secondary",
      text: useLegacyBbt
        ? t("settings_zotero_switch_sqlite")
        : t("settings_zotero_switch_bbt"),
      attr: { type: "button" },
    });
    bbtBtn.addEventListener("click", () => {
      this._libraryConfigDraftDirty = true;
      settings.zotero_source_mode = useLegacyBbt ? "sqlite" : "bbt";
      void this.plugin.saveSettings();
      this.display();
    });
  }

  /** Render the OCR detail view (Issue #96: 3-state UX). */
  _renderOcrDetail(containerEl: HTMLElement, opts?: InlineRenderOpts): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    const env = this._capabilityState?.ocr ?? createUnknownEnvelope("ocr");
    const isIncompleteOnly =
      env.user_state === "action_required" &&
      env.reason?.code === "ocr.incomplete";
    if (!opts?.inline) {
      this._renderModuleDetailShell(containerEl, "ocr", !isIncompleteOnly);
    }
    const body = containerEl.createDiv({ cls: "pf-module-body" });
    new Setting(body).setName(t("md_ocr_status")).setHeading();
    if (env.user_state === "detection_failed") {
      body.createEl("p", {
        cls: "pf-status-checking",
        text: t("md_status_refresh_hint"),
      });
    }

    const rustReport = this.plugin?._ocrUpgradesReport ?? null;
    const ruleDetails = rustReport?.rule_summaries
      ? (Object.values(rustReport.rule_summaries) as Array<{
          id: string;
          summary_zh?: string;
          summary_en?: string;
          count: number;
        }>)
      : undefined;
    const pipelineVersion =
      rustReport?.target_engine_version || env.pipeline_version;
    const lastPipelineVersion = env.last_pipeline_version;
    const staleCount = env.pipeline_version_summary?.stale ?? 0;
    // Shared Rust plan: complete → exact derived_only_keys is the only
    // count (no max-mixing probe counts); incomplete → no dispatch;
    // absent (old daemon) → legacy probe max for the fact row only.
    const planIncomplete = rustReport?.plan_complete === false;
    const derivedKeys = exactDerivedOnlyKeys(rustReport);
    const localUpgradeCount =
      rustReport?.plan_complete === true
        ? derivedKeys.length
        : planIncomplete
          ? 0
          : Math.max(
              env.asset_refresh?.local_rebuildable ?? staleCount,
              rustReport?.derived_only_count ?? 0
            );
    const cardUpgradeCount = derivedKeys.length;
    const refreshErrorText =
      rustReport?.refresh_error_code === "runtime_outdated"
        ? t("ocr_plan_refresh_runtime_outdated")
        : rustReport?.refresh_error
          ? t("ocr_plan_refresh_failed").replace(
              "{err}",
              rustReport.refresh_error
            )
          : undefined;
    const onOcrRedetect = () => {
      void this.plugin?.checkAndMaybeAutoUpgradeOcr?.({
        autoStart: false,
        forceRefresh: true,
      });
      this._refreshAllReadModels();
    };
    const totalPapers = Math.max(
      env.asset_refresh?.total_papers ??
        (env.pipeline_version_summary as any)?.total ??
        0,
      rustReport?.ocr_atoms?.total ?? 0
    );
    const tasks: ActiveBackgroundTask[] =
      this.plugin.getActiveBackgroundTasks?.() ?? [];
    const activeOcrTask = tasks.find((task) => task.kind === "ocr");
    const ownsLocalOcr = () => {
      const client = this.getClient();
      const op = client?.activeOperationId;
      return op
        ? /^(action\.)?ocr\./.test(op)
        : Boolean(
            this.plugin._ocrRunning &&
            !this.plugin._indexRunLocal &&
            client?.isOperationActive?.()
          );
    };
    const quarantinedItems = rustReport?.quarantined_items ?? [];
    const needsReOcrKeySet = new Set(exactNeedsReOcrKeys(rustReport));
    const needsReOcrItems = (rustReport?.needs_re_ocr_items ?? []).filter(
      (item: { zotero_key: string }) => needsReOcrKeySet.has(item.zotero_key)
    );
    const needsReOcrCount = needsReOcrItems.length;
    const updateAvailable =
      planIncomplete ||
      cardUpgradeCount > 0 ||
      quarantinedItems.length > 0 ||
      needsReOcrCount > 0;
    // paper_states breakdown: when present it outranks "up to date" —
    // every abnormal category gets its own count row (state_counts keeps
    // its legacy field name; per-paper state/action/reason here).
    const paperStateCounts: Record<string, number> = {};
    const paperStateKeys: Record<string, string[]> = {};
    const planStateEntries = Object.entries(
      rustReport?.paper_states ?? {}
    ) as Array<
      [string, { state?: string; action?: string; reason?: string } | undefined]
    >;
    for (const [k, ps] of planStateEntries) {
      if (!ps?.state || ps.state === "current") continue;
      paperStateCounts[ps.state] = (paperStateCounts[ps.state] ?? 0) + 1;
      (paperStateKeys[ps.state] ??= []).push(k);
    }
    const hasCompletePlanStates =
      rustReport?.plan_complete === true && planStateEntries.length > 0;
    const abnormalStateTotal = Object.values(paperStateCounts).reduce(
      (n, v) => n + v,
      0
    );
    const actionableAbnormalTotal = Object.entries(paperStateCounts).reduce(
      (n, [state, count]) =>
        state === "no_pdf" || state === "quality_warning" ? n : n + count,
      0
    );
    const NEXT_BY_STATE: Record<string, { zh: string; en: string }> = {
      no_pdf: {
        zh: "补齐附件并同步后再解析",
        en: "Add the attachment and sync, then re-OCR",
      },
      pdf_missing: {
        zh: "补齐本地 PDF 并同步",
        en: "Restore the local PDF and sync",
      },
      source_conflict: {
        zh: "核对附件来源后重新检测",
        en: "Verify the attachment source, then re-detect",
      },
      source_unknown: {
        zh: "确认来源无误后重新检测",
        en: "Confirm the source, then re-detect",
      },
      catalog_refresh_pending: {
        zh: "本地索引待校准，PDF 原件完整",
        en: "Local index calibration needed; PDFs are intact",
      },
      unconfirmed: {
        zh: "检查云端提交状态后再决定重试",
        en: "Check the cloud submission before retrying",
      },
      submitted: {
        zh: "等待云端处理或检查提交状态",
        en: "Wait for the cloud job or check its status",
      },
      running: {
        zh: "等待云端完成",
        en: "Wait for the cloud job to finish",
      },
      download_pending: {
        zh: "等待结果下载并本地落盘",
        en: "Wait for the result download to land locally",
      },
      blocked: {
        zh: "查看阻塞原因（凭证/网络）后重试",
        en: "Fix the blocker (credentials/network), then retry",
      },
      failed: {
        zh: "查看失败原因后重新解析",
        en: "Review the failure, then re-OCR",
      },
      quarantined: {
        zh: "查看隔离原因后重试",
        en: "Review the quarantine reason, then retry",
      },
      retry_pending: {
        zh: "等待自动重试或手动重试",
        en: "Wait for auto-retry or retry manually",
      },
      local_rebuild: {
        zh: "可零费用本地重建",
        en: "Zero-cost local rebuild available",
      },
      needs_ocr: {
        zh: "可普通云端解析",
        en: "Ready for ordinary cloud OCR",
      },
      needs_re_ocr: {
        zh: "可重新上传解析",
        en: "Ready to re-upload for OCR",
      },
      quality_warning: {
        zh: "检查解析质量，必要时重新解析",
        en: "Review OCR quality; re-OCR if needed",
      },
    };
    const autoUpgrading = Boolean(this.plugin?._ocrAutoUpgradeInFlight);
    const isRunning =
      env.activity_state === "running" ||
      Boolean(activeOcrTask) ||
      autoUpgrading;

    const isZhOcr = getActiveLang(this.app) === "zh";
    const onCurrentCount = Number(
      env.pipeline_version_summary?.on_current ?? 0
    );
    const ocrHistDone = Number(
      (
        env as unknown as {
          historical_activity?: { current?: number };
        }
      )?.historical_activity?.current ?? 0
    );
    // #13: probe ocr_counts is authoritative when present — its with_pdf
    // denominator excludes nopdf rows, and pending excludes them too.
    // The legacy total-minus-parsed derivation is only a fallback.
    const ocrCounts = env.ocr_counts;
    const hasOcrCounts = typeof ocrCounts?.with_pdf === "number";
    const planNoPdf = paperStateCounts["no_pdf"] ?? 0;
    const displayTotalPapers = hasCompletePlanStates
      ? Math.max(0, planStateEntries.length - planNoPdf)
      : hasOcrCounts
        ? Number(ocrCounts?.with_pdf ?? 0)
        : totalPapers;
    const noPdfCount = hasCompletePlanStates
      ? planNoPdf
      : hasOcrCounts
        ? Number(ocrCounts?.no_pdf ?? 0)
        : 0;
    const parsedCount = hasCompletePlanStates
      ? planStateEntries.filter(
          ([, ps]) =>
            ps?.state === "current" ||
            ps?.state === "quality_warning" ||
            ps?.state === "local_rebuild"
        ).length
      : hasOcrCounts
        ? displayTotalPapers > 0
          ? Math.min(displayTotalPapers, Number(ocrCounts?.parsed ?? 0))
          : Number(ocrCounts?.parsed ?? 0)
        : totalPapers > 0
          ? Math.min(
              totalPapers,
              Math.max(
                onCurrentCount + localUpgradeCount,
                ocrHistDone,
                onCurrentCount
              )
            )
          : Math.max(
              onCurrentCount + localUpgradeCount,
              ocrHistDone,
              onCurrentCount
            );
    const pendingOcrCount = hasCompletePlanStates
      ? (paperStateCounts["needs_ocr"] ?? 0)
      : hasOcrCounts
        ? Number(ocrCounts?.pending ?? 0)
        : Math.max(0, totalPapers - parsedCount);
    const incompleteCount =
      env.reason?.code === "ocr.incomplete"
        ? Math.max(1, Number(env.action?.primary?.scope_count ?? 1))
        : 0;
    if (totalPapers > 0 || env.user_state !== "setup_required") {
      const facts = body.createDiv({
        cls: "pf-module-facts pf-tnum",
        attr: { "data-pf-testid": "ocr-status-facts" },
      });
      const r1 = facts.createDiv({ cls: "pf-module-fact" });
      r1.createEl("span", { text: isZhOcr ? "已完成 OCR" : "OCR completed" });
      r1.createEl("span", {
        text:
          pendingOcrCount > 0
            ? isZhOcr
              ? `${parsedCount} / ${displayTotalPapers} 篇（另有 ${pendingOcrCount} 篇未解析）`
              : `${parsedCount} / ${displayTotalPapers} (${pendingOcrCount} pending)`
            : isZhOcr
              ? `${parsedCount} / ${displayTotalPapers} 篇`
              : `${parsedCount} / ${displayTotalPapers}`,
      });
      const r2 = facts.createDiv({ cls: "pf-module-fact" });
      r2.createEl("span", {
        text: pipelineVersion
          ? isZhOcr
            ? `本地结构版本 (v${pipelineVersion})`
            : `Structure version (v${pipelineVersion})`
          : isZhOcr
            ? "本地结构版本"
            : "Structure version",
      });
      r2.createEl("span", {
        text: planIncomplete
          ? t("ocr_plan_incomplete")
          : localUpgradeCount > 0
            ? isZhOcr
              ? `${localUpgradeCount} 篇可零费用本地升级`
              : `${localUpgradeCount} upgradable (zero OCR cost)`
            : actionableAbnormalTotal > 0
              ? isZhOcr
                ? `${actionableAbnormalTotal} 篇需处理（见下方分类）`
                : `${actionableAbnormalTotal} need attention (see categories)`
              : abnormalStateTotal > 0
                ? isZhOcr
                  ? "无待升级（见下方分类）"
                  : "No upgrades needed (see categories)"
                : isZhOcr
                  ? "全部最新"
                  : "Up to date",
      });
      const r3 = facts.createDiv({ cls: "pf-module-fact" });
      r3.createEl("span", {
        text: isZhOcr ? "结构完整性" : "Artifact integrity",
      });
      r3.createEl("span", {
        text:
          incompleteCount > 0
            ? isZhOcr
              ? `${incompleteCount} 篇结构产物待本地补全`
              : `${incompleteCount} paper(s) need local repair`
            : isZhOcr
              ? "完整"
              : "Complete",
      });
      const pfPluginHost = this.plugin as unknown as {
        openPaperPdf?: (key: string) => void;
        openOcrDiagnostic?: (key: string) => void;
      };
      for (const [state, count] of Object.entries(paperStateCounts)) {
        const next = NEXT_BY_STATE[state];
        const stateKeys = paperStateKeys[state] ?? [];
        const rState = facts.createDiv({
          cls: "pf-module-fact",
          attr: {
            "data-pf-testid": `ocr-state-fact-${state}`,
            "data-pf-state": state,
            ...(next
              ? { title: next[isZhOcr ? "zh" : "en"] }
              : state === "no_pdf"
                ? {
                    title: isZhOcr
                      ? "Zotero 中没有 PDF 附件的纯题录条目，不计入 OCR 解析进度分母。"
                      : "Citation-only entries without a PDF attachment in Zotero; excluded from the OCR denominator.",
                  }
                : {}),
          },
        });
        rState.createEl("span", {
          text:
            state === "no_pdf"
              ? t("ocr_ws_status_nopdf")
              : t(`ocr_ws_status_${state}`) === `ocr_ws_status_${state}`
                ? state
                : t(`ocr_ws_status_${state}`),
        });
        const sampleTitles = stateKeys
          .slice(0, 3)
          .map((k) => this._resolvePaperTitle(k))
          .join(", ");
        rState.createEl("span", {
          text:
            (isZhOcr ? `${count} 篇` : `${count}`) +
            (sampleTitles ? ` · ${sampleTitles}` : "") +
            (next ? ` — ${next[isZhOcr ? "zh" : "en"]}` : ""),
        });

        // Actionable clickable paper-title recovery list for non-done states
        if (
          stateKeys.length > 0 &&
          state !== "done" &&
          state !== "current" &&
          state !== "no_pdf"
        ) {
          const recList = facts.createDiv({
            cls: "pf-recovery-list",
            attr: { "data-pf-testid": `ocr-recovery-list-${state}` },
          });
          for (const k of stateKeys.slice(0, 6)) {
            const row = recList.createDiv({
              cls: "pf-recovery-row",
              attr: { "data-paper-key": k },
            });
            const main = row.createDiv({ cls: "pf-recovery-main" });
            const resolvedTitle = this._resolvePaperTitle(k);
            const titleBtn = main.createEl("button", {
              cls: "pf-recovery-title-btn",
              text: resolvedTitle,
              attr: {
                type: "button",
                title: resolvedTitle !== k ? `${resolvedTitle} (${k})` : k,
              },
            });
            titleBtn.addEventListener("click", () => {
              if (typeof pfPluginHost?.openPaperPdf === "function") {
                pfPluginHost.openPaperPdf(k);
              } else {
                pfPluginHost?.openOcrDiagnostic?.(k);
              }
            });
            if (next) {
              main.createEl("span", {
                cls: "pf-recovery-meta",
                text: next[isZhOcr ? "zh" : "en"],
              });
            }
            const actionsEl = row.createDiv({ cls: "pf-recovery-actions" });
            if (typeof pfPluginHost?.openOcrDiagnostic === "function") {
              const inspBtn = actionsEl.createEl("button", {
                cls: "pf-btn pf-btn-ghost",
                text: isZhOcr ? "查看详情" : "Inspect",
                attr: { type: "button" },
              });
              inspBtn.addEventListener("click", () => {
                pfPluginHost.openOcrDiagnostic?.(k);
              });
            }
            if (state !== "pdf_missing") {
              const retryOneBtn = actionsEl.createEl("button", {
                cls: "pf-btn pf-btn-secondary",
                text: isZhOcr ? "重试解析" : "Retry OCR",
                attr: {
                  type: "button",
                  "data-pf-testid": `ocr-retry-paper-${k}`,
                },
              });
              retryOneBtn.addEventListener("click", () => {
                void this._runOcrForKeys([k], { mode: "run" });
              });
            }
          }
        }
      }
      if (noPdfCount > 0 && !(paperStateCounts["no_pdf"] > 0)) {
        const r4 = facts.createDiv({
          cls: "pf-module-fact",
          attr: {
            "data-pf-testid": "ocr-nopdf-fact",
            title: isZhOcr
              ? "Zotero 中没有 PDF 附件的纯题录条目，属于正常库内数据，不计入待解析。"
              : "Citation-only entries without a PDF attachment in Zotero; excluded from pending OCR.",
          },
        });
        r4.createEl("span", {
          text: isZhOcr
            ? "无附件（不计入待解析）"
            : "No PDF (not counted as pending)",
        });
        r4.createEl("span", {
          text: isZhOcr
            ? `${noPdfCount} 篇无 PDF，未纳入上方分母`
            : `${noPdfCount} without PDF, excluded from the denominator above`,
        });
      }
    }

    if (isRunning) {
      // ── State: Running ──
      const daemonJobId = activeOcrTask?.jobId;
      const ownsStream = ownsLocalOcr();
      const mergedProgress = activeOcrTask
        ? {
            current: activeOcrTask.current ?? 0,
            total: activeOcrTask.total ?? 0,
            key: activeOcrTask.key ?? "",
          }
        : autoUpgrading || ownsStream
          ? this.plugin._ocrProgress
          : null;
      const canStop =
        activeOcrTask?.pausable !== false &&
        Boolean(daemonJobId || ownsStream || autoUpgrading);
      const runningCard = renderAssetUpgradeCard(body, {
        isRunning: true,
        localRebuildable: cardUpgradeCount,
        upgradeKeys: derivedKeys,
        planIncomplete,
        refreshError: refreshErrorText,
        onRedetect: onOcrRedetect,
        totalPapers,
        pipelineVersion,
        ruleDetails,
        quarantinedItems,
        needsReOcrCount,
        needsReOcrItems,
        quarantineOpen: this._ocrQuarantineOpen,
        onToggleQuarantine: (open) => {
          this._ocrQuarantineOpen = open;
        },
        resolvePaperTitle: (key) => this._resolvePaperTitle(key),
        onOpenPaper: (key) => {
          const h = this.plugin as unknown as {
            openPaperPdf?: (k: string) => void;
            openOcrDiagnostic?: (k: string) => void;
          };
          if (typeof h?.openPaperPdf === "function") h.openPaperPdf(key);
          else h?.openOcrDiagnostic?.(key);
        },
        onReOcrNeeds: (keys) => this._runOcrForKeys(keys),
        progress: mergedProgress,
        canStop,
        onStop: () => {
          if (autoUpgrading) this.plugin.pauseAutoOcrUpgrade?.();
          if (daemonJobId) {
            void this.getClient()
              .daemonCancelJob(daemonJobId)
              .then((r) => {
                if (!r?.ok)
                  pfNotify(
                    this,
                    t("ocr_cancel_failed") || "Could not stop the task.",
                    6000
                  );
              })
              .catch(() =>
                pfNotify(
                  this,
                  t("ocr_cancel_failed") || "Could not stop the task.",
                  6000
                )
              );
          } else if (ownsStream && ownsLocalOcr()) {
            try {
              this.getClient().cancelActiveOperation();
            } catch {
              pfNotify(
                this,
                t("ocr_cancel_failed") || "Could not stop the task.",
                6000
              );
            }
          }
        },
      });
      if (runningCard) {
        runningCard.setAttribute("data-pf-testid", "ocr-upgrade-card");
        runningCard
          .querySelector(".pf-asset-upgrade-bar-fill")
          ?.setAttribute("data-pf-progress-fill", "");
        runningCard
          .querySelector(".pf-asset-upgrade-progress-meta .pf-tnum")
          ?.setAttribute("data-pf-progress-text", "");
        runningCard
          .querySelector(".pf-asset-upgrade-pct")
          ?.setAttribute("data-pf-progress-pct", "");
      }
    } else if (updateAvailable) {
      // ── State: Local Asset Upgrade Available / Quarantine Summary (DS-4) ──
      renderAssetUpgradeCard(body, {
        isRunning: false,
        localRebuildable: cardUpgradeCount,
        upgradeKeys: derivedKeys,
        planIncomplete,
        refreshError: refreshErrorText,
        onRedetect: onOcrRedetect,
        totalPapers,
        pipelineVersion,
        ruleDetails,
        quarantinedItems,
        needsReOcrCount,
        needsReOcrItems,
        quarantineOpen: this._ocrQuarantineOpen,
        onToggleQuarantine: (open) => {
          this._ocrQuarantineOpen = open;
        },
        resolvePaperTitle: (key) => this._resolvePaperTitle(key),
        onOpenPaper: (key) => {
          const h = this.plugin as unknown as {
            openPaperPdf?: (k: string) => void;
            openOcrDiagnostic?: (k: string) => void;
          };
          if (typeof h?.openPaperPdf === "function") h.openPaperPdf(key);
          else h?.openOcrDiagnostic?.(key);
        },
        onReOcrNeeds: (keys) => this._runOcrForKeys(keys),
        onRetryQuarantined: (keys) => {
          const c = this.getClient();
          if (typeof c?.daemonClearOcrQuarantine === "function") {
            if (!keys?.length) return;
            void c.daemonClearOcrQuarantine(keys).then((result) => {
              if (!result?.cleared) {
                pfNotify(this, t("ocr_plan_incomplete"), 6000);
                return;
              }
              if (this.plugin) {
                this.plugin._ocrAutoUpgradePausedByUser = false;
              }
              return this.plugin?.checkAndMaybeAutoUpgradeOcr?.({
                autoStart: true,
                forceRefresh: true,
                confirmedKeys: keys,
              });
            });
          }
        },
        onStartUpgrade: (keys) => {
          if (planIncomplete) {
            pfNotify(this, t("ocr_plan_incomplete"), 6000);
            return;
          }
          const execKeys = [
            ...new Set((keys?.length ? keys : derivedKeys).filter(Boolean)),
          ];
          if (execKeys.length === 0) {
            pfNotify(this, t("ocr_plan_incomplete"), 6000);
            return;
          }
          new PaperForgeConfirmModal(
            this.app,
            {
              title: t("ocr_local_upgrade_modal_title"),
              effectLabel: t("ocr_local_upgrade_modal_body")
                .replace("{stale}", String(execKeys.length))
                .replace("{version}", pipelineVersion || "latest"),
              confirmLabel: t("ocr_local_upgrade_btn").replace(
                "{stale}",
                String(execKeys.length)
              ),
              cancelLabel: t("maintenance_confirm_cancel"),
            },
            () => {
              if (planIncomplete) {
                pfNotify(this, t("ocr_plan_incomplete"), 6000);
                return;
              }
              if (this.plugin) {
                this.plugin._ocrAutoUpgradePausedByUser = false;
              }
              // Same exact list as displayed; main's auto path re-reads
              // derived_only_keys and refuses incomplete plans. Never
              // fall back to a scope=all rebuild when keys are absent.
              if (
                typeof this.plugin?.checkAndMaybeAutoUpgradeOcr === "function"
              ) {
                void this.plugin.checkAndMaybeAutoUpgradeOcr({
                  autoStart: true,
                  forceRefresh: true,
                  confirmedKeys: execKeys,
                });
              } else {
                pfNotify(this, t("ocr_plan_incomplete"), 6000);
              }
            }
          ).open();
        },
      });
    } else if (env.user_state === "ready") {
      // ── State: Ready ──
      renderStatusBadge(body, "ready", t("cc_state_ready"));
      const readyText = pipelineVersion
        ? t("ocr_state_ready")
            .replace(
              "{count}",
              String(
                env.action?.primary?.scope_count ??
                  (env.pipeline_version_summary as any)?.total ??
                  ""
              )
            )
            .replace("{version}", pipelineVersion)
        : t("ocr_state_ready_no_version").replace(
            "{count}",
            String(
              env.action?.primary?.scope_count ??
                (env.pipeline_version_summary as any)?.total ??
                ""
            )
          );
      body.createEl("p", { text: readyText, cls: "pf-status-ok" });
      // Papers nobody has processed yet are outstanding WORK, not a fault:
      // the module stays "ready" and the run action is an ordinary button.
      if (env.reason?.code === "ocr.pending") {
        body.createEl("p", {
          text: this._getModuleConsequence("ocr", env),
          cls: "pf-setup-status",
        });
        renderActionButton(body, {
          label: env.action?.primary?.label || t("action_ocr_run") || "Run OCR",
          onClick: () => this._dispatchOcrAction("run"),
        });
      }
      // Update banner (secondary notice when a newer pipeline is available)
      if (
        pipelineVersion &&
        lastPipelineVersion &&
        pipelineVersion !== lastPipelineVersion
      ) {
        const banner = body.createDiv({ cls: "pf-ocr-update-banner" });
        banner.createEl("span", {
          text: t("ocr_state_update_available").replace(
            "{version}",
            pipelineVersion
          ),
        });
      }
    } else if (
      env.user_state === "action_required" &&
      env.reason?.code === "ocr.incomplete"
    ) {
      renderInlineBanner(body, {
        tone: "warning",
        message: isZhOcr
          ? `仅 ${incompleteCount} 篇已解析论文的本地结构产物中断未完成，点击修复仅在本地重算（零 OCR 费用，不会重新识别 PDF）。`
          : `${incompleteCount} already-parsed paper(s) have interrupted local derived artifacts. Repair recomputes locally at zero OCR cost.`,
        actionLabel: isZhOcr
          ? "本地修复（零 OCR 费用）"
          : "Repair locally (Zero OCR cost)",
        onAction: () => this._dispatchOcrAction("rebuild"),
      });
    } else if (
      env.user_state === "action_required" &&
      env.reason?.code === "ocr.source_conflict"
    ) {
      const conflictKeys = paperStateKeys["source_conflict"] ?? [];
      const conflictCount = Math.max(
        conflictKeys.length,
        Number(
          env.ocr_counts?.source_conflict ??
            env.action?.primary?.scope_count ??
            1
        )
      );
      const resolver = body.createDiv({
        cls: "pf-ocr-conflict-resolver",
        attr: { "data-pf-testid": "ocr-conflict-resolver" },
      });
      const rHead = resolver.createDiv({ cls: "pf-ocr-conflict-head" });
      rHead.createEl("div", {
        cls: "pf-ocr-conflict-title",
        text: isZhOcr
          ? `有 ${conflictCount} 篇文献的正文 PDF 与旧 OCR 记录不一致`
          : `${conflictCount} paper(s) have a PDF mismatch against existing OCR`,
      });
      const listHost = resolver.createDiv({ cls: "pf-ocr-conflict-list" });
      listHost.createEl("div", {
        cls: "pf-text-muted",
        text: isZhOcr ? "正在识别冲突详情…" : "Inspecting conflicts…",
      });

      const ocrCli = this.getClient();
      const loadAndRenderConflicts = async () => {
        if (typeof ocrCli?.ocrConflicts !== "function") {
          listHost.empty();
          listHost.createEl("div", {
            cls: "pf-text-muted",
            text:
              conflictKeys.slice(0, 8).join(", ") ||
              (isZhOcr ? "请先更新运行环境。" : "Update runtime to inspect."),
          });
          return;
        }
        try {
          const resp = await ocrCli.ocrConflicts(
            conflictKeys.length > 0 ? conflictKeys : undefined
          );
          const items = resp?.conflicts ?? [];
          if (!listHost.isConnected) return;
          listHost.empty();
          if (items.length === 0) {
            resolver.remove();
            const reconciled = resp?.stale_reconciled ?? [];
            if (
              (reconciled.length > 0 || conflictKeys.length > 0) &&
              !this._ocrConflictAutoRefreshedThisOpen
            ) {
              this._ocrConflictAutoRefreshedThisOpen = true;
              const staleToClear =
                reconciled.length > 0 ? reconciled : conflictKeys;
              if (this.plugin?._ocrUpgradesReport?.paper_states) {
                for (const k of staleToClear) {
                  delete this.plugin._ocrUpgradesReport.paper_states[k];
                }
              }
              this._refreshAllModules();
            }
            return;
          }
          const driftItems = items.filter(
            (x) => x.conflict_kind === "fingerprint_drift"
          );
          if (
            driftItems.length > 0 &&
            !rHead.querySelector(".pf-ocr-conflict-batch")
          ) {
            const batchBtn = rHead.createEl("button", {
              cls: "pf-btn pf-btn-ghost pf-ocr-conflict-batch",
              text: isZhOcr
                ? `保留全部同名同页项 (${driftItems.length})`
                : `Keep all same-file (${driftItems.length})`,
              attr: { type: "button" },
            });
            batchBtn.addEventListener("click", () => {
              batchBtn.disabled = true;
              void (async () => {
                for (const d of driftItems) {
                  await ocrCli.ocrResolveConflict(
                    d.zotero_key,
                    "accept_existing"
                  );
                }
                this._refreshAllModules();
              })();
            });
          }
          for (const item of items) {
            const row = listHost.createDiv({
              cls: "pf-ocr-conflict-row",
              attr: { "data-pf-key": item.zotero_key },
            });
            const info = row.createDiv({ cls: "pf-ocr-conflict-info" });
            const titleLine = info.createDiv({
              cls: "pf-ocr-conflict-row-head",
            });
            const titleLink = titleLine.createEl("button", {
              cls: "pf-ocr-conflict-paper-link",
              text: item.title || item.zotero_key,
              attr: { type: "button", title: item.zotero_key },
            });
            titleLink.addEventListener("click", () => {
              (
                this.plugin as unknown as {
                  openPaperPdf?: (key: string) => void;
                }
              )?.openPaperPdf?.(item.zotero_key);
            });
            const tagText =
              item.conflict_kind === "fingerprint_drift"
                ? isZhOcr
                  ? "PDF 已修改（页数未变）"
                  : "PDF edited (same pages)"
                : item.conflict_kind === "pdf_selection_conflict"
                  ? isZhOcr
                    ? "多 PDF 待指定"
                    : "Multiple PDFs"
                  : isZhOcr
                    ? "正文与旧 OCR 不一致"
                    : "Content mismatch";
            titleLine.createEl("span", {
              cls: `pf-ocr-conflict-tag pf-ocr-conflict-tag--${item.conflict_kind}`,
              text: tagText,
            });
            info.createEl("div", {
              cls: "pf-ocr-conflict-compare",
              text: isZhOcr
                ? `当前正文: ${item.current_pdf_name || "未解析"} (${item.current_pages}p)  ·  旧 OCR: ${item.recorded_pdf_name || "未知"} (${item.recorded_pages}p)`
                : `Current PDF: ${item.current_pdf_name || "unknown"} (${item.current_pages}p)  ·  Prior OCR: ${item.recorded_pdf_name || "unknown"} (${item.recorded_pages}p)`,
            });

            const actions = row.createDiv({ cls: "pf-ocr-conflict-actions" });
            const runResolve = async (
              action: "accept_existing" | "lock_pdf" | "re_ocr",
              locator = ""
            ) => {
              actions
                .querySelectorAll("button")
                .forEach((b) => ((b as HTMLButtonElement).disabled = true));
              try {
                await ocrCli.ocrResolveConflict(
                  item.zotero_key,
                  action,
                  locator
                );
                if (this.plugin?._ocrUpgradesReport?.paper_states) {
                  delete this.plugin._ocrUpgradesReport.paper_states[
                    item.zotero_key
                  ];
                }
                if (typeof ocrCli?.daemonOcrUpgrades === "function") {
                  const fresh = await ocrCli
                    .daemonOcrUpgrades()
                    .catch(() => null);
                  if (fresh && this.plugin) {
                    this.plugin._ocrUpgradesReport = fresh;
                  }
                }
                row.remove();
                if (action === "re_ocr") {
                  void this._runOcrForKeys([item.zotero_key], { mode: "run" });
                }
                if (listHost.childElementCount === 0) {
                  this._refreshAllModules();
                }
              } catch (err) {
                pfNotify(this, formatHumanError(err));
                actions
                  .querySelectorAll("button")
                  .forEach((b) => ((b as HTMLButtonElement).disabled = false));
              }
            };

            if (
              item.conflict_kind === "pdf_selection_conflict" &&
              item.candidates.length > 0
            ) {
              const hasUncertain = item.candidates.some(
                (c) => c.pdf_role === "uncertain"
              );
              const nonSiCount = item.candidates.filter(
                (c) => c.pdf_role !== "supplementary"
              ).length;
              if (hasUncertain || nonSiCount >= 2) {
                info.createEl("div", {
                  cls: "pf-ocr-conflict-uncertain-hint",
                  text: isZhOcr
                    ? "存在多个候选或待确认 PDF，建议先点「预览所选」核对首页后再设为主 PDF。"
                    : "Multiple or uncertain PDF candidates detected — preview the selected file before setting it as the main PDF.",
                  attr: { "data-pf-testid": "ocr-conflict-uncertain-hint" },
                });
              }
              const sel = actions.createEl("select", {
                cls: "pf-ocr-conflict-select",
              }) as HTMLSelectElement;
              const fnCounts = new Map<string, number>();
              for (const c of item.candidates) {
                const key = String(c.filename || "").toLowerCase();
                fnCounts.set(key, (fnCounts.get(key) ?? 0) + 1);
              }
              for (const c of item.candidates) {
                const needsTag =
                  (fnCounts.get(String(c.filename || "").toLowerCase()) ?? 0) >=
                  2;
                const tag = needsTag ? extractCandidateParentTag(c) : undefined;
                sel.createEl("option", {
                  text: formatConflictCandidateOptionLabel(c, isZhOcr, tag),
                  attr: { value: c.locator },
                });
              }
              const previewBtn = actions.createEl("button", {
                cls: "pf-btn pf-btn-ghost",
                text: isZhOcr ? "预览所选" : "Preview",
                attr: {
                  type: "button",
                  "data-pf-testid": "ocr-conflict-preview-candidate",
                },
              });
              previewBtn.addEventListener("click", () => {
                const chosen = item.candidates.find(
                  (c) => c.locator === sel.value
                );
                const target = (chosen?.path || chosen?.locator || "").trim();
                if (!target) {
                  pfNotify(
                    this,
                    isZhOcr
                      ? "未找到该候选 PDF 的路径"
                      : "Candidate PDF path is unavailable"
                  );
                  return;
                }
                const isAbsOs =
                  path.isAbsolute(target) || /^[a-zA-Z]:[\\/]/.test(target);
                if (!isAbsOs) {
                  void this.app.workspace.openLinkText(target, "", true);
                  return;
                }
                const electronShell = (
                  window as unknown as {
                    require?: (m: string) => {
                      shell?: { openPath?: (p: string) => Promise<string> };
                    };
                  }
                )?.require?.("electron")?.shell;
                if (typeof electronShell?.openPath === "function") {
                  void electronShell.openPath(target).then((err) => {
                    if (err) pfNotify(this, formatHumanError(err));
                  });
                  return;
                }
                const openPdf = (
                  this.plugin as unknown as {
                    openPaperPdf?: (key: string) => void;
                  }
                )?.openPaperPdf;
                if (typeof openPdf === "function") {
                  openPdf(item.zotero_key);
                } else {
                  pfNotify(this, target);
                }
              });
              const lockBtn = actions.createEl("button", {
                cls: "mod-cta",
                text: isZhOcr ? "设为主 PDF" : "Set main PDF",
                attr: { type: "button" },
              });
              lockBtn.addEventListener("click", () => {
                void runResolve("lock_pdf", sel.value);
              });
            } else if (item.conflict_kind === "fingerprint_drift") {
              const keepBtn = actions.createEl("button", {
                cls: "mod-cta",
                text: isZhOcr ? "确认同一文件（零费用）" : "Keep OCR (Free)",
                attr: { type: "button" },
              });
              keepBtn.addEventListener("click", () => {
                void runResolve("accept_existing");
              });
              const redoBtn = actions.createEl("button", {
                cls: "pf-btn pf-btn-ghost",
                text: isZhOcr ? "重新解析" : "Re-OCR",
                attr: { type: "button" },
              });
              redoBtn.addEventListener("click", () => {
                void runResolve("re_ocr");
              });
            } else {
              const redoBtn = actions.createEl("button", {
                cls: "mod-cta",
                text: isZhOcr ? "按正文重新解析" : "Re-OCR main PDF",
                attr: { type: "button" },
              });
              redoBtn.addEventListener("click", () => {
                void runResolve("re_ocr");
              });
              const keepBtn = actions.createEl("button", {
                cls: "pf-btn pf-btn-ghost",
                text: isZhOcr ? "保留现有 OCR" : "Keep existing OCR",
                attr: { type: "button" },
              });
              keepBtn.addEventListener("click", () => {
                void runResolve("accept_existing");
              });
            }
          }
        } catch (err) {
          if (!listHost.isConnected) return;
          listHost.empty();
          const errRow = listHost.createDiv({ cls: "pf-ocr-conflict-error" });
          errRow.createEl("div", {
            cls: "pf-text-muted",
            text: formatHumanError(err),
          });
          const retryBtn = errRow.createEl("button", {
            cls: "pf-btn pf-btn-ghost",
            text: isZhOcr ? "重试" : "Retry",
            attr: {
              type: "button",
              "data-pf-testid": "ocr-conflict-retry",
            },
          });
          retryBtn.addEventListener("click", () => {
            listHost.empty();
            listHost.createEl("div", {
              cls: "pf-text-muted",
              text: isZhOcr ? "正在识别冲突详情…" : "Inspecting conflicts…",
            });
            void loadAndRenderConflicts();
          });
        }
      };
      void loadAndRenderConflicts();
    } else if (
      env.user_state === "action_required" &&
      env.reason?.code === "ocr.pdf_missing"
    ) {
      renderInlineBanner(body, {
        tone: "warning",
        message: isZhOcr
          ? "部分文献记录的 PDF 附件文件在磁盘上缺失，请在 Zotero 确认附件已下载后重新同步。"
          : "Some papers reference a PDF attachment that is missing on disk. Check Zotero attachments, then re-sync.",
        actionLabel: isZhOcr ? "重新同步 Zotero" : "Re-sync Zotero",
        onAction: () => this._runManualSync(),
      });
    }
    const ocrActionRow = body.createDiv({ cls: "pf-module-action-row" });
    if (!isRunning) {
      // Inline PaddleOCR API Key field with visibility eye toggle (no wizard hijack!)
      const keyCfg = body.createDiv({
        cls: "pf-sr-cfg pf-ocr-inline-key-cfg",
        attr: { "data-pf-testid": "ocr-inline-credential-box" },
      });
      const keyLabelRow = keyCfg.createDiv({ cls: "pf-sr-cfg-row" });
      keyLabelRow.createEl("label", {
        text: isZhOcr ? "PaddleOCR API 密钥" : "PaddleOCR API Key",
        cls: "pf-sr-cfg-lbl",
        attr: { for: "pf-ocr-inline-key-input" },
      });
      const keyRow = keyLabelRow.createDiv({ cls: "pf-inline-key-row" });
      const keyInput = keyRow.createEl("input", {
        cls: "pf-inline-key-input",
        attr: {
          id: "pf-ocr-inline-key-input",
          type: "password",
          autocomplete: "off",
          "data-pf-testid": "ocr-inline-key-input",
          placeholder: this.plugin.settings._paddleocr_configured
            ? t("settings_secret_saved_placeholder")
            : isZhOcr
              ? "输入 PaddleOCR API 密钥…"
              : "Enter PaddleOCR API key…",
        },
      }) as HTMLInputElement;
      const eyeBtn = keyRow.createEl("button", {
        cls: "pf-btn pf-btn-ghost",
        text: isZhOcr ? "显示" : "Show",
        attr: {
          type: "button",
          "aria-label": isZhOcr ? "显示或隐藏密钥" : "Toggle key visibility",
          "aria-pressed": "false",
          "data-pf-testid": "ocr-inline-key-toggle",
        },
      });
      eyeBtn.addEventListener("click", () => {
        const revealed = keyInput.type === "text";
        keyInput.type = revealed ? "password" : "text";
        eyeBtn.textContent = revealed
          ? isZhOcr
            ? "显示"
            : "Show"
          : isZhOcr
            ? "隐藏"
            : "Hide";
        eyeBtn.setAttribute("aria-pressed", String(!revealed));
      });
      const saveKeyBtn = keyRow.createEl("button", {
        cls: "pf-btn pf-btn-secondary",
        text: isZhOcr ? "保存并测试" : "Save & Test",
        attr: {
          type: "button",
          "data-pf-testid": "ocr-inline-key-save",
        },
      }) as HTMLButtonElement;
      const keyStatus = keyCfg.createEl("span", {
        cls: "pf-test-conn-status",
        attr: { role: "status" },
      });
      saveKeyBtn.addEventListener("click", () => {
        const val = keyInput.value.trim();
        if (!val && !this.plugin.settings._paddleocr_configured) {
          keyStatus.className = "pf-test-conn-status is-err";
          keyStatus.textContent = isZhOcr
            ? "请先填写密钥"
            : "Enter a key first";
          return;
        }
        saveKeyBtn.disabled = keyInput.disabled = true;
        keyStatus.className = "pf-test-conn-status";
        keyStatus.textContent = isZhOcr
          ? "正在保存并测试…"
          : "Saving & testing…";
        void (async () => {
          let phase: "save" | "test" = "save";
          try {
            if (val) {
              const saved = await this._storeSetupSecret(
                "paddleocr-api-key",
                val
              );
              if (!saved) {
                throw new SecretSaveError(
                  isZhOcr ? "保存失败" : "Failed to save key"
                );
              }
              keyInput.value = "";
            }
            phase = "test";
            const cli = this.getClient();
            if (typeof cli?.ocrTestConnection === "function") {
              const res = await cli.ocrTestConnection();
              if (res?.passed) {
                keyStatus.className = "pf-test-conn-status is-ok";
                keyStatus.textContent = isZhOcr ? "✓ 已连通" : "✓ Connected";
              } else {
                keyStatus.className = "pf-test-conn-status is-err";
                keyStatus.textContent =
                  res?.error ||
                  res?.fix ||
                  (isZhOcr ? "连接测试未通过" : "Connection test failed");
              }
            } else {
              keyStatus.className = "pf-test-conn-status is-ok";
              keyStatus.textContent = isZhOcr ? "✓ 已保存" : "✓ Saved";
            }
          } catch (err) {
            keyStatus.className = "pf-test-conn-status is-err";
            keyStatus.textContent =
              phase === "save" || err instanceof SecretSaveError
                ? t("err_secret_save_failed").replace(
                    "{reason}",
                    formatHumanError(err)
                  )
                : formatProviderConnectionError(
                    String((err as { message?: unknown })?.message ?? err),
                    "ocr",
                    isZhOcr
                  );
          } finally {
            saveKeyBtn.disabled = keyInput.disabled = false;
          }
        })();
      });

      // Collapse rarely edited Job URL & Model under a clean disclosure toggle
      const advOcrDetails = body.createEl("details", {
        cls: "pf-adv-inline-details pf-ocr-advanced-details",
        attr: { "data-pf-testid": "ocr-advanced-details" },
      });
      advOcrDetails.createEl("summary", {
        text: isZhOcr
          ? "高级接口设置（Job URL / 模型名）"
          : "Advanced endpoint settings (Job URL / Model)",
      });
      const ocrCfg = advOcrDetails.createDiv({
        cls: "pf-sr-cfg pf-ocr-endpoint-cfg",
      });
      const ocrUrlRow = ocrCfg.createDiv({ cls: "pf-sr-cfg-row" });
      ocrUrlRow.createEl("label", {
        text: t("ocr_job_url_label") || "PaddleOCR Job URL",
        cls: "pf-sr-cfg-lbl",
      });
      const ocrUrlInput = ocrUrlRow.createEl("input", {
        cls: "pf-ocr-cfg-input",
        attr: {
          type: "text",
          "data-pf-testid": "ocr-job-url-input",
          placeholder: "https://paddleocr.aistudio-app.com/api/v2/ocr/jobs",
        },
      }) as HTMLInputElement;
      ocrUrlInput.value = this.plugin.settings.paddleocr_job_url || "";
      ocrUrlInput.addEventListener("change", () => {
        this._setVectorDbConfig("paddleocr_job_url", ocrUrlInput);
      });

      const ocrModelRow = ocrCfg.createDiv({ cls: "pf-sr-cfg-row" });
      ocrModelRow.createEl("label", {
        text: t("ocr_model_label") || "PaddleOCR Model",
        cls: "pf-sr-cfg-lbl",
      });
      const ocrModelInput = ocrModelRow.createEl("input", {
        cls: "pf-ocr-cfg-input",
        attr: {
          type: "text",
          "data-pf-testid": "ocr-model-input",
          placeholder: "PaddleOCR-VL-1.6",
        },
      }) as HTMLInputElement;
      ocrModelInput.value = this.plugin.settings.paddleocr_model || "";
      ocrModelInput.addEventListener("change", () => {
        this._setVectorDbConfig("paddleocr_model", ocrModelInput);
      });
    }
  }
  /** Render the Memory detail view (Issue #78). */
  private _mcpTargetRelpath(platform: string): string {
    const p = (platform || "claude").toLowerCase();
    if (p === "opencode") return "opencode.json";
    if (p === "cursor") return ".cursor/mcp.json";
    return ".mcp.json";
  }

  private _getVaultMcpConfigStatus(
    vaultBase: string,
    platform: string
  ): "ready" | "stale_binary" | "not_configured" {
    if (!vaultBase) return "not_configured";
    const rel = this._mcpTargetRelpath(platform);
    const targetFile = path.join(vaultBase, rel);
    if (!fs.existsSync(targetFile)) return "not_configured";
    try {
      const parsed = JSON.parse(fs.readFileSync(targetFile, "utf-8")) as Record<
        string,
        unknown
      >;
      if ((platform || "").toLowerCase() === "opencode") {
        const mcp = parsed.mcp as
          | Record<string, Record<string, unknown>>
          | undefined;
        const pf = mcp?.paperforge;
        if (!pf) return "not_configured";
        const cmdArr = Array.isArray(pf.command) ? pf.command : [];
        const bin = String(cmdArr[0] || "");
        return bin && fs.existsSync(bin) ? "ready" : "stale_binary";
      }
      const servers = parsed.mcpServers as
        | Record<string, Record<string, unknown>>
        | undefined;
      const pf = servers?.paperforge;
      if (!pf) return "not_configured";
      const bin = String(pf.command || "");
      return bin && fs.existsSync(bin) ? "ready" : "stale_binary";
    } catch {
      return "not_configured";
    }
  }

  private _resolvePreferredDaemonBin(vaultBase: string): string {
    if (process.env.PF_INCLUDE_GALLERY === "0") return "";
    const stable = managedNativeDaemonPath();
    if (fs.existsSync(stable)) return stable;
    const found = resolveNativeDaemonBinary({ vaultPath: vaultBase });
    if (found) {
      return syncStableDaemonEntry(found);
    }
    return stable;
  }

  private _buildLocalMcpConfig(
    vaultBase: string,
    platform: string,
    binPath: string
  ): { targetRel: string; snippet: Record<string, unknown>; text: string } {
    if (process.env.PF_INCLUDE_GALLERY === "0") {
      return { targetRel: "", snippet: {}, text: "" };
    }
    const p = (platform || "claude").toLowerCase();
    const targetRel = this._mcpTargetRelpath(p);
    if (p === "opencode") {
      const snippet = {
        mcp: {
          paperforge: {
            type: "local",
            command: [binPath, "--mcp", "--vault", vaultBase],
            enabled: true,
          },
        },
      };
      return { targetRel, snippet, text: JSON.stringify(snippet, null, 2) };
    }
    const snippet = {
      mcpServers: {
        paperforge: {
          command: binPath,
          args: ["--mcp", "--vault", vaultBase],
        },
      },
    };
    if (p === "codex") {
      const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const toml = `[mcp_servers.paperforge]\ncommand = "${esc(binPath)}"\nargs = ["--mcp", "--vault", "${esc(vaultBase)}"]`;
      return { targetRel, snippet, text: toml };
    }
    return { targetRel, snippet, text: JSON.stringify(snippet, null, 2) };
  }

  private _readSkillHubAndInstallCount(): {
    hubReady: boolean;
    hubDir: string;
    installCount: number;
  } {
    if (process.env.PF_INCLUDE_GALLERY === "0") {
      return { hubReady: false, hubDir: "", installCount: 0 };
    }
    const home = os.homedir();
    const hubDir = path.join(home, ".paperforge", "skills", "paperforge");
    const hubReady = fs.existsSync(path.join(hubDir, "SKILL.md"));
    let installCount = 0;
    try {
      const regFile = path.join(home, ".paperforge", "agent-installs.json");
      if (fs.existsSync(regFile)) {
        const parsed = JSON.parse(fs.readFileSync(regFile, "utf-8")) as {
          installs?: unknown[];
        };
        if (Array.isArray(parsed?.installs)) {
          installCount = parsed.installs.length;
        }
      }
    } catch {
      // Ignore corrupt registry during status display
    }
    return { hubReady, hubDir, installCount };
  }

  private _switchingVector = false;
  private _vectorError = "";

  /** Keep local indexing off until the entire target is in place. */
  private async _switchVector(
    preset: { id: string; baseUrl: string; model: string },
    provider = "openai_sdk",
    opts?: { silentNotice?: boolean; _retriedMigration?: boolean }
  ): Promise<boolean> {
    if (this._switchingVector) return false;
    this._switchingVector = true;
    const cli = this.getClient();
    const local = preset.id === "local_onnx";
    const target = {
      vector_db_api_base: preset.baseUrl,
      vector_db_api_model: preset.model,
      vector_db_provider_type: local ? "onnx_local" : provider,
      local_embedding_enabled: local,
    };
    const undo = new Map<string, string | boolean>();
    const previous = Object.fromEntries(
      Object.keys(target).map((key) => [
        key,
        this.plugin.settings[key as keyof typeof target],
      ])
    );
    this._vectorError = "";
    try {
      const fields = (await cli.configList()).fields;
      const old = new Map(fields.map((f) => [f.key, f]));
      for (const key of Object.keys(target)) {
        const field = old.get(key);
        if (
          !field ||
          field.source === "environment" ||
          field.source === "override"
        )
          throw new Error(key);
      }
      const write = async (key: string, value: string | boolean) => {
        const prior = old.get(key)!.value;
        if (!undo.has(key)) undo.set(key, prior);
        await cli.configSet(key, String(value));
      };
      if (String(old.get("local_embedding_enabled")!.value) === "true") {
        await write("local_embedding_enabled", false);
      }
      for (const [key, value] of Object.entries(target)) {
        if (key === "local_embedding_enabled") continue;
        if (
          key !== "local_embedding_enabled" &&
          String(old.get(key)!.value) === value
        )
          continue;
        await write(key, value);
      }
      const verify = async (enabled: boolean) => {
        const effective = (await cli.configList()).fields;
        for (const [key, value] of Object.entries(target)) {
          const expected = key === "local_embedding_enabled" ? enabled : value;
          if (
            String(effective.find((f) => f.key === key)?.value) !==
            String(expected)
          )
            throw new Error(key);
        }
      };
      await verify(false);
      if (local) {
        await write("local_embedding_enabled", true);
        await verify(true);
      }
      Object.assign(this.plugin.settings, target);
      await this.plugin.saveSettings();
      this._localEmbedStatusCache.clear();
      return true;
    } catch (err) {
      if (isConfigMigrationRequiredError(err)) {
        this._configMigrationRequired = true;
        if (!opts?._retriedMigration) {
          const migrated = await this._tryAutoMigrateConfigOnce();
          if (migrated) {
            this._switchingVector = false;
            return await this._switchVector(preset, provider, {
              ...opts,
              _retriedMigration: true,
            });
          }
        }
      }
      let restored = true;
      for (const [key, value] of Array.from(undo).reverse()) {
        try {
          await cli.configSet(key, String(value));
        } catch {
          restored = false;
        }
      }
      Object.assign(this.plugin.settings, previous);
      this._vectorError =
        restored && isConfigMigrationRequiredError(err)
          ? formatHumanError(err)
          : `${t(restored ? "local_embed_switch_failed" : "local_embed_verify_settings")} ${formatHumanError(err)}`;
      if (!opts?.silentNotice) {
        pfNotify(this, this._vectorError);
      }
      return false;
    } finally {
      this._switchingVector = false;
    }
  }

  refreshLocalEmbedStatus(): void {
    this._localEmbedRefresh?.();
  }

  /** Current effective provider/model identity used to keep the last known
   *  local-embedding status separate per model through redraws. */
  private _vectorModelKey(): string {
    if (process.env.PF_INCLUDE_GALLERY === "0") return "";
    const s = this.plugin.settings;
    return `${s.vector_db_provider_type || ""}|${s.vector_db_api_base || ""}|${s.vector_db_api_model || ""}`;
  }
  private _renderLocalEmbeddingCard(host: HTMLElement, isZh: boolean): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    // A new card supersedes any previous card: its in-flight replies and
    // poller become obsolete.
    const cardGen = ++this._localEmbedCardGen;
    if (this._localEmbedPollTimer) {
      clearInterval(this._localEmbedPollTimer);
      this._localEmbedPollTimer = null;
    }
    const settings = this.plugin.settings;
    const isLocalEnabled =
      Boolean(settings.local_embedding_enabled) &&
      (settings.vector_db_provider_type || "").toLowerCase() === "onnx_local";

    const card = host.createDiv({
      cls: "pf-local-embed-card",
      attr: { "data-pf-testid": "local-embed-card" },
    });
    const head = card.createDiv({ cls: "pf-local-embed-head" });
    head.createEl("strong", {
      cls: "pf-local-embed-title",
      text: t("local_embed_title"),
    });
    const toggleWrap = head.createEl("label", {
      cls: "pf-kit-switch pf-local-embed-toggle",
    });
    const toggle = toggleWrap.createEl("input", {
      cls: "pf-kit-switch-input",
      attr: {
        type: "checkbox",
        "data-pf-testid": "local-embed-toggle",
        "aria-label": t("local_embed_title"),
      },
    }) as HTMLInputElement;
    toggle.checked = isLocalEnabled;
    toggleWrap.createEl("span", {
      cls: "pf-kit-switch-track",
      attr: { "aria-hidden": "true" },
    });

    const desc = card.createDiv({ cls: "pf-local-embed-desc" });
    desc.createEl("div", { text: t("local_embed_desc_size") });
    desc.createEl("div", { text: t("local_embed_desc_auto") });

    const statusHost = card.createDiv({
      cls: "pf-local-embed-status-host",
      attr: { "data-pf-testid": "local-embed-status-host" },
    });

    const cli = this.getClient();
    const isCurrentCard = () =>
      cardGen === this._localEmbedCardGen && host.contains(card);
    let lastStatus =
      this._localEmbedStatusCache.get(this._vectorModelKey()) ?? null;
    let readFailed = false;
    let actionError = "";
    let actionErrorDirect = false;
    let request = 0;
    const run = async (
      kind: "pause" | "resume" | "retry",
      button: HTMLButtonElement
    ) => {
      button.disabled = true;
      ++request;
      reading = false;
      try {
        if (kind === "pause") {
          const result = await cli.pauseAutoEmbed();
          if (!result.paused || result.ok === false)
            throw new Error(result.reason || "pause");
        } else {
          const result =
            kind === "retry"
              ? await cli.retryAutoEmbed()
              : await cli.resumeAutoEmbed();
          if (!result.started || result.ok === false)
            throw new Error(result.reason || kind);
        }
        actionError = "";
        actionErrorDirect = false;
        await refresh();
      } catch (err) {
        if (!isCurrentCard()) return;
        actionError = formatHumanError(err);
        actionErrorDirect = false;
        paintStatus(lastStatus);
      } finally {
        button.disabled = false;
      }
    };
    const paintBuildProgress = (
      st: LocalEmbedStatusDto,
      text: HTMLElement,
      fill: HTMLElement
    ) => {
      const cur = st.build_current;
      const tot = st.build_total;
      const valid =
        typeof cur === "number" &&
        typeof tot === "number" &&
        Number.isSafeInteger(cur) &&
        Number.isSafeInteger(tot) &&
        cur >= 0 &&
        tot > 0 &&
        cur <= tot;
      if (fill.parentElement) fill.parentElement.hidden = !valid;
      text.textContent = valid
        ? t("local_embed_status_running")
            .replace("{cur}", String(cur))
            .replace("{tot}", String(tot))
        : t("local_embed_status_running_unknown");
      if (valid) fill.style.width = `${(cur / tot) * 100}%`;
    };

    const paintStatus = (st: LocalEmbedStatusDto | null) => {
      if (!actionError && toggle.checked && st?.status === "downloading") {
        const existingDl = statusHost.querySelector<HTMLElement>(
          '[data-pf-testid="local-embed-status-downloading"]'
        );
        const textSpan = existingDl?.querySelector<HTMLElement>(
          '[data-pf-testid="local-embed-downloading-text"]'
        );
        const fillEl = existingDl?.querySelector<HTMLElement>(
          ".pf-local-embed-progress-fill"
        );
        if (existingDl && textSpan && fillEl) {
          const isLegacyGte =
            Boolean(st.is_legacy_local_model) ||
            String(settings.vector_db_api_model || "")
              .toLowerCase()
              .includes("gte-multilingual");
          const fallbackBytes = (isLegacyGte ? 340 : 270) * 1024 * 1024;
          const dlMb = Math.round((st.downloaded_bytes || 0) / (1024 * 1024));
          const totMb = Math.max(
            1,
            Math.round((st.total_bytes || fallbackBytes) / (1024 * 1024))
          );
          const pct = Math.round(st.progress_pct || 0);
          textSpan.textContent = t("local_embed_status_downloading")
            .replace("{pct}", String(pct))
            .replace("{dl}", String(dlMb))
            .replace("{tot}", String(totMb));
          fillEl.style.width = `${Math.min(100, Math.max(4, pct))}%`;
          return;
        }
      }
      if (
        !actionError &&
        toggle.checked &&
        st?.status === "ready" &&
        st?.active_job_kind === "embed"
      ) {
        const existingRun = statusHost.querySelector<HTMLElement>(
          '[data-pf-testid="local-embed-task-bar"].is-running'
        );
        const runText = existingRun?.querySelector<HTMLElement>(
          '[data-pf-testid="local-embed-running-text"]'
        );
        const fillEl = existingRun?.querySelector<HTMLElement>(
          ".pf-local-embed-progress-fill"
        );
        if (existingRun && runText && fillEl) {
          paintBuildProgress(st, runText, fillEl);
          return;
        }
      }
      if (
        !actionError &&
        toggle.checked &&
        st?.status === "ready" &&
        st?.deferred_for_ocr &&
        st?.active_job_kind !== "embed"
      ) {
        const existingDef = statusHost.querySelector<HTMLElement>(
          '[data-pf-testid="local-embed-deferred-bar"]'
        );
        const msgEl = existingDef?.querySelector<HTMLElement>(
          ".pf-local-embed-task-msg"
        );
        if (existingDef && msgEl) {
          const pendingCnt = Number(st.pending_papers ?? 0);
          msgEl.textContent =
            pendingCnt > 0
              ? t("local_embed_status_deferred_ocr_count").replace(
                  "{pending}",
                  String(pendingCnt)
                )
              : t("local_embed_status_deferred_ocr");
          return;
        }
      }
      statusHost.empty();
      if (actionError) {
        const eb = statusHost.createDiv({
          cls: "pf-local-embed-status is-error",
          attr: { "data-pf-testid": "local-embed-status-error", role: "alert" },
        });
        eb.createEl("span", {
          text: actionErrorDirect
            ? actionError
            : t("local_embed_action_failed").replace("{err}", actionError),
        });
      }
      if (!toggle.checked) {
        statusHost.createDiv({
          cls: "pf-local-embed-status is-disabled",
          text: t("local_embed_status_disabled"),
          attr: { "data-pf-testid": "local-embed-status-disabled" },
        });
        return;
      }
      if (!st) {
        if (readFailed) {
          const box = statusHost.createDiv({
            cls: "pf-local-embed-status is-error",
            attr: {
              "data-pf-testid": "local-embed-status-unavailable",
              role: "alert",
            },
          });
          box.createEl("span", { text: t("local_embed_status_unavailable") });
          const retryBtn = box.createEl("button", {
            cls: "pf-local-embed-retry-btn",
            text: t("local_embed_retry"),
            attr: {
              type: "button",
              "data-pf-testid": "local-embed-read-retry-btn",
            },
          });
          retryBtn.addEventListener("click", () => void refresh());
          return;
        }
        statusHost.createDiv({
          cls: "pf-local-embed-status is-downloading",
          text: t("local_embed_status_checking"),
          attr: { "data-pf-testid": "local-embed-status-checking" },
        });
        return;
      }
      if (st.status === "not_installed") {
        const box = statusHost.createDiv({
          cls: "pf-local-embed-status is-downloading",
          attr: { "data-pf-testid": "local-embed-status-not-installed" },
        });
        box.createEl("div", {
          text: st.paused
            ? t("local_embed_status_paused").replace("{pending}", "0")
            : t("local_embed_status_not_started"),
        });
        const installBtn = box.createEl("button", {
          cls: "pf-btn pf-btn-primary pf-local-embed-retry-btn",
          text: st.paused
            ? t("local_embed_resume_build")
            : t("local_embed_install_model"),
          attr: { type: "button", "data-pf-testid": "local-embed-install-btn" },
        });
        installBtn.addEventListener(
          "click",
          () => void run("resume", installBtn)
        );
        return;
      }
      if (st.status === "downloading") {
        const isLegacyGte =
          Boolean(st.is_legacy_local_model) ||
          String(settings.vector_db_api_model || "")
            .toLowerCase()
            .includes("gte-multilingual");
        const fallbackBytes = (isLegacyGte ? 340 : 270) * 1024 * 1024;
        const dlMb = Math.round((st.downloaded_bytes || 0) / (1024 * 1024));
        const totMb = Math.max(
          1,
          Math.round((st.total_bytes || fallbackBytes) / (1024 * 1024))
        );
        const pct = Math.round(st.progress_pct || 0);
        const box = statusHost.createDiv({
          cls: "pf-local-embed-status is-downloading",
          attr: { "data-pf-testid": "local-embed-status-downloading" },
        });
        box.createEl("div", {
          text: t("local_embed_status_downloading")
            .replace("{pct}", String(pct))
            .replace("{dl}", String(dlMb))
            .replace("{tot}", String(totMb)),
          attr: { "data-pf-testid": "local-embed-downloading-text" },
        });
        const bar = box.createDiv({ cls: "pf-local-embed-progress" });
        const fill = bar.createDiv({ cls: "pf-local-embed-progress-fill" });
        fill.style.width = `${Math.min(100, Math.max(4, pct))}%`;
        return;
      }
      if (st.status === "error") {
        const box = statusHost.createDiv({
          cls: "pf-local-embed-status is-error",
          attr: { "data-pf-testid": "local-embed-status-error", role: "alert" },
        });
        box.createEl("span", {
          text: st.download_interrupted
            ? t("local_embed_status_stalled")
            : t("local_embed_status_error").replace(
                "{err}",
                st.error || (isZh ? "未知错误" : "Unknown error")
              ),
        });
        const errBtns = box.createDiv({ cls: "pf-local-embed-err-actions" });
        const retryBtn = errBtns.createEl("button", {
          cls: "pf-local-embed-retry-btn",
          text: t("local_embed_retry"),
          attr: { type: "button", "data-pf-testid": "local-embed-retry-btn" },
        });
        retryBtn.addEventListener("click", () => void run("retry", retryBtn));
        if (typeof cli?.pauseAutoEmbed === "function") {
          const skipBtn = errBtns.createEl("button", {
            cls: "pf-btn pf-btn-ghost pf-local-embed-skip-btn",
            text: t("local_embed_skip_for_now"),
            attr: { type: "button", "data-pf-testid": "local-embed-pause-btn" },
          });
          skipBtn.addEventListener("click", () => void run("pause", skipBtn));
        }
        return;
      }
      const rawEp = String(st.active_ep || "");
      const friendlyEp =
        !rawEp ||
        rawEp === "CPUExecutionProvider" ||
        rawEp.toLowerCase().includes("cpu")
          ? isZh
            ? "本地 CPU（免费离线）"
            : "Local CPU (free offline)"
          : rawEp;
      const epLabel = st.reranker_ready
        ? isZh
          ? `${friendlyEp} · 自动精度精排`
          : `${friendlyEp} · Precision reranker`
        : friendlyEp;
      statusHost.createDiv({
        cls: "pf-local-embed-status is-ready",
        text: t("local_embed_status_ready").replace("{ep}", epLabel),
        attr: { "data-pf-testid": "local-embed-status-ready" },
      });

      // ── Vector Build Control Strip (calm, explicit, pauseable) ──
      const isEmbedding = st.active_job_kind === "embed";
      const pendingCnt = Number(st.pending_papers ?? 0);
      const isFastEngine = String(st.model_id || "")
        .toLowerCase()
        .includes("potion");
      const estMins = isFastEngine
        ? Math.max(1, Math.ceil(pendingCnt / 600))
        : Math.max(1, Number(st.estimated_minutes ?? 1));
      const hasSavedCheckpoint =
        Boolean(st.shadow_matches_config) && Number(st.shadow_current ?? 0) > 0;
      if (st.external_build_pid && !isEmbedding) {
        statusHost.createDiv({
          cls: "pf-local-embed-task-bar",
          text: t("local_embed_status_external_build").replace(
            "{pid}",
            String(st.external_build_pid)
          ),
        });
      } else if (isEmbedding) {
        const taskBar = statusHost.createDiv({
          cls: "pf-local-embed-task-bar is-running",
          attr: { "data-pf-testid": "local-embed-task-bar" },
        });
        const top = taskBar.createDiv({ cls: "pf-local-embed-task-top" });
        const runText = top.createEl("span", {
          attr: { "data-pf-testid": "local-embed-running-text" },
        });
        const pauseBtn = top.createEl("button", {
          cls: "pf-btn pf-btn-secondary",
          text: t("local_embed_pause_build"),
          attr: { type: "button", "data-pf-testid": "local-embed-pause-btn" },
        });
        pauseBtn.addEventListener("click", () => void run("pause", pauseBtn));
        const bar = taskBar.createDiv({ cls: "pf-local-embed-progress" });
        const fill = bar.createDiv({ cls: "pf-local-embed-progress-fill" });
        paintBuildProgress(st, runText, fill);
      } else if (st.paused) {
        const taskBar = statusHost.createDiv({
          cls: "pf-local-embed-task-bar is-paused",
          attr: { "data-pf-testid": "local-embed-task-bar" },
        });
        taskBar.createEl("span", {
          cls: "pf-local-embed-task-msg",
          text:
            st.pause_reason === "interrupted"
              ? t("activity_interrupted")
              : t("local_embed_status_paused").replace(
                  "{pending}",
                  String(pendingCnt)
                ),
        });
        if (hasSavedCheckpoint) {
          taskBar.createEl("div", {
            cls: "pf-local-embed-checkpoint-hint",
            text: t("local_embed_checkpoint_hint")
              .replace("{cur}", String(st.shadow_current ?? 0))
              .replace("{tot}", String(st.shadow_total ?? st.ocr_done ?? 0)),
            attr: { "data-pf-testid": "local-embed-checkpoint-hint" },
          });
        }
        const resumeBtn = taskBar.createEl("button", {
          cls: "pf-btn pf-btn-primary",
          text: t("local_embed_resume_build"),
          attr: { type: "button", "data-pf-testid": "local-embed-resume-btn" },
        });
        resumeBtn.addEventListener(
          "click",
          () => void run("resume", resumeBtn)
        );
      } else if (st.deferred_for_ocr) {
        const taskBar = statusHost.createDiv({
          cls: "pf-local-embed-task-bar is-deferred",
          attr: { "data-pf-testid": "local-embed-deferred-bar" },
        });
        taskBar.createEl("span", {
          cls: "pf-local-embed-task-msg",
          text:
            pendingCnt > 0
              ? t("local_embed_status_deferred_ocr_count").replace(
                  "{pending}",
                  String(pendingCnt)
                )
              : t("local_embed_status_deferred_ocr"),
        });
      } else if (st.needs_manual_rebuild) {
        const taskBar = statusHost.createDiv({
          cls: "pf-local-embed-task-bar is-confirm",
          attr: { "data-pf-testid": "local-embed-task-bar" },
        });
        const tpl = st.is_model_switch
          ? t("local_embed_rebuild_prompt_switch")
          : t("local_embed_rebuild_prompt_backlog");
        taskBar.createEl("span", {
          cls: "pf-local-embed-task-msg",
          text: tpl
            .replace("{count}", String(pendingCnt))
            .replace("{mins}", String(estMins)),
        });
        if (hasSavedCheckpoint) {
          taskBar.createEl("div", {
            cls: "pf-local-embed-checkpoint-hint",
            text: t("local_embed_checkpoint_hint")
              .replace("{cur}", String(st.shadow_current ?? 0))
              .replace("{tot}", String(st.shadow_total ?? st.ocr_done ?? 0)),
            attr: { "data-pf-testid": "local-embed-checkpoint-hint" },
          });
        }
        const btnRow = taskBar.createDiv({
          cls: "pf-local-embed-task-actions",
        });
        const startBtn = btnRow.createEl("button", {
          cls: "pf-btn pf-btn-primary",
          text: t("local_embed_start_build"),
          attr: { type: "button", "data-pf-testid": "local-embed-start-btn" },
        });
        startBtn.addEventListener("click", () => void run("resume", startBtn));
      } else if (
        st.ocr_done !== undefined &&
        pendingCnt === 0 &&
        !st.is_model_switch
      ) {
        statusHost.createDiv({
          cls: "pf-local-embed-task-bar is-uptodate",
          text:
            st.has_indexable_content === false || st.ocr_done === 0
              ? t("local_embed_status_no_eligible")
              : t("local_embed_status_uptodate"),
          attr: { "data-pf-testid": "local-embed-task-bar" },
        });
      }

      const isLegacyLocalModel =
        Boolean(st.is_legacy_local_model) ||
        String(settings.vector_db_api_model || "")
          .toLowerCase()
          .includes("gte-multilingual");
      if (isLegacyLocalModel) {
        const upgBar = statusHost.createDiv({
          cls: "pf-local-embed-upgrade-bar",
          attr: { "data-pf-testid": "local-embed-upgrade-bar" },
        });
        upgBar.createEl("div", {
          cls: "pf-local-embed-upgrade-title",
          text: t("local_embed_legacy_upgrade_title"),
        });
        upgBar.createEl("div", {
          cls: "pf-local-embed-upgrade-desc",
          text: t("local_embed_legacy_upgrade_desc"),
        });
        const upgActions = upgBar.createDiv({
          cls: "pf-local-embed-task-actions",
        });
        const upgBtn = upgActions.createEl("button", {
          cls: "pf-btn pf-btn-primary",
          text: t("local_embed_legacy_upgrade_btn"),
          attr: {
            type: "button",
            "data-pf-testid": "local-embed-upgrade-fast-btn",
          },
        });
        upgBtn.addEventListener("click", () => {
          upgBtn.disabled = true;
          upgBtn.textContent = t("local_embed_legacy_upgrading");
          void (async () => {
            try {
              if (
                await this._switchVector(
                  EMBEDDING_PRESETS.find((p) => p.id === "local_onnx")!
                )
              ) {
                await run("resume", upgBtn);
              }
            } finally {
              if (upgBtn.isConnected) {
                upgBtn.disabled = false;
                upgBtn.textContent = t("local_embed_legacy_upgrade_btn");
              }
            }
          })();
        });
      }
    };

    const stopPolling = () => {
      if (this._localEmbedPollTimer) {
        clearInterval(this._localEmbedPollTimer);
        this._localEmbedPollTimer = null;
      }
    };

    let reading = false;
    const refresh = async () => {
      if (!isCurrentCard() || !toggle.checked || !cli.getLocalEmbedStatus)
        return;
      const seq = ++request;
      reading = true;
      const st = await cli.getLocalEmbedStatus().catch(() => null);
      if (seq !== request || !isCurrentCard() || !toggle.checked) return;
      reading = false;
      readFailed = !st;
      if (st) {
        lastStatus = st;
        this._localEmbedStatusCache.set(this._vectorModelKey(), st);
      }
      paintStatus(lastStatus);
      if (
        st &&
        st.status !== "downloading" &&
        !st.active_job_kind &&
        !st.external_build_pid
      )
        stopPolling();
      else if (!this._localEmbedPollTimer && lastStatus) {
        this._localEmbedPollTimer = setInterval(() => {
          if (!card.isConnected || !isCurrentCard()) stopPolling();
          else if (!reading) void refresh();
        }, 1500);
      }
    };
    this._localEmbedRefresh = () => void refresh();
    paintStatus(lastStatus);
    void refresh();
    toggle.addEventListener("change", () => {
      void (async () => {
        const next = toggle.checked;
        toggle.disabled = true;
        ++request;
        stopPolling();
        const ok = await this._switchVector(
          next
            ? EMBEDDING_PRESETS.find((p) => p.id === "local_onnx")!
            : { id: "custom", baseUrl: "", model: "text-embedding-3-small" },
          "openai_sdk",
          { silentNotice: true }
        );
        if (!isCurrentCard()) return;
        toggle.disabled = false;
        toggle.checked = ok ? next : !next;
        actionError = ok
          ? ""
          : this._vectorError || t("local_embed_switch_failed");
        actionErrorDirect = !ok;
        if (ok) lastStatus = null;
        paintStatus(lastStatus);
        if (toggle.checked) await refresh();
        if (ok && this.containerEl?.contains(card)) this.refreshIfOpen();
      })();
    });
  }

  private _buildLocalOnboardingPrompt(
    vaultBase: string,
    binPath: string,
    skillHubDir: string,
    isZh: boolean
  ): string {
    if (process.env.PF_INCLUDE_GALLERY === "0") return "";
    const checkCmd = `"${binPath}" mcp-check --vault "${vaultBase}" --mcp-config "<MCP_CONFIG_PATH>" --probe-mcp --json`;
    if (isZh) {
      return (
        `请为当前 Agent 环境接入 PaperForge 全局轻量 MCP 服务（**推荐写入你自身平台的全局 MCP 配置**以便跨项目随时调用；在无关编程/闲聊中保持完全静默，**不要往用户的 Obsidian Vault 根目录写入 \`.agents/\` 或 \`.mcp.json\` 等杂项文件**）：\n\n` +
        `### 本机真实路径（禁止猜测或自行拼接）\n` +
        `- Vault 路径：\`${vaultBase}\`\n` +
        `- MCP 稳定入口：\`${binPath}\`\n` +
        `- MCP 启动参数：\`["--mcp", "--vault", "${vaultBase}"]\`\n` +
        `- 可选 Skill 源目录：\`${skillHubDir}\`\n\n` +
        `### 请按以下 2 步接入并验证\n` +
        `1. **注册 \`paperforge\` 全局 stdio MCP 服务**：按你自身平台的原生全局配置格式，非破坏性地合并添加名为 \`paperforge\` 的 stdio 服务，严禁覆盖用户已有其他 MCP 服务。连接后服务端会在握手时自动注入精简操作规程与 11 个 MCP 工具。\n` +
        `2. **运行握手自检**：\n   \`\`\`bash\n   ${checkCmd}\n   \`\`\`\n` +
        `   确认 \`data.mcp_handshake_ok == true\`；如当前会话支持热加载，立即调用 \`paperforge_brief\` 完成实时握手。`
      );
    }
    return (
      `Connect your Agent harness to the PaperForge global lightweight MCP server (**recommended: register in your harness's global MCP config** so it works across projects while staying silent on unrelated coding chats; **do NOT write \`.agents/\` or \`.mcp.json\` clutter into the user's Obsidian Vault root**):\n\n` +
      `### Verified Local Paths\n` +
      `- Vault path: \`${vaultBase}\`\n` +
      `- Stable MCP binary: \`${binPath}\`\n` +
      `- MCP args: \`["--mcp", "--vault", "${vaultBase}"]\`\n` +
      `- Optional Skill source: \`${skillHubDir}\`\n\n` +
      `### Execute these 2 steps and verify\n` +
      `1. **Register \`paperforge\` stdio MCP server globally** and non-destructively in your native config without overwriting existing servers. PaperForge auto-injects concise instructions and all 11 tools on handshake.\n` +
      `2. **Run handshake check**:\n   \`\`\`bash\n   ${checkCmd}\n   \`\`\`\n` +
      `   Confirm \`data.mcp_handshake_ok == true\`, then call \`paperforge_brief\` if hot-reload is active.`
    );
  }

  private _detectLocalVaultConfiguredPlatforms(vaultBase: string): string[] {
    if (!vaultBase) return [];
    const found: string[] = [];
    for (const [plat, rel] of [
      ["claude", ".mcp.json"],
      ["cursor", ".cursor/mcp.json"],
      ["opencode", "opencode.json"],
    ] as const) {
      if (this._getVaultMcpConfigStatus(vaultBase, plat) === "ready") {
        found.push(plat);
      } else {
        void rel;
      }
    }
    return found;
  }

  private _getEffectiveAgentPresence(): AgentPresenceSnapshotDto {
    const vaultBase = this._getVaultBasePath() || undefined;
    if (this._agentPresenceCache) {
      return this._agentPresenceCache;
    }
    if (typeof this.plugin.getAgentPresence === "function") {
      const fromPlugin = this.plugin.getAgentPresence() as
        | AgentPresenceSnapshotDto
        | null
        | undefined;
      if (fromPlugin && typeof fromPlugin === "object") {
        return fromPlugin;
      }
    }
    const localPlatforms = this._detectLocalVaultConfiguredPlatforms(
      vaultBase ?? ""
    );
    return normalizeAgentPresenceSnapshot({}, vaultBase, localPlatforms);
  }

  private _tryGetClient(): PaperForgeClient | null {
    try {
      return this.getClient();
    } catch {
      return null;
    }
  }

  private _refreshAgentPresenceOnce(): void {
    if (this._agentPresenceProbedThisSession) return;
    this._agentPresenceProbedThisSession = true;
    if (typeof this.plugin.refreshAgentPresence === "function") {
      void (
        this.plugin.refreshAgentPresence() as Promise<AgentPresenceSnapshotDto | null>
      )
        .then((next) => {
          if (next && typeof next === "object") {
            const prevSig = this._agentPresenceCache
              ? JSON.stringify(this._agentPresenceCache)
              : null;
            this._agentPresenceCache = next;
            if (prevSig !== JSON.stringify(next)) {
              this.refreshIfOpen();
            }
          }
        })
        .catch(() => undefined);
      return;
    }
    const client = this._tryGetClient();
    if (!client || typeof client.getAgentSessions !== "function") return;
    const vaultBase = this._getVaultBasePath() || undefined;
    void client
      .getAgentSessions(vaultBase)
      .then((next) => {
        if (!next || typeof next !== "object") return;
        const prevSig = this._agentPresenceCache
          ? JSON.stringify(this._agentPresenceCache)
          : null;
        this._agentPresenceCache = next;
        if (prevSig !== JSON.stringify(next)) {
          this.refreshIfOpen();
        }
      })
      .catch(() => undefined);
  }

  private _formatAgentPresenceBadgeText(
    presence: AgentPresenceSnapshotDto,
    includeTool = false
  ): string {
    const primary = presence.active_sessions[0];
    const clientName = primary
      ? formatAgentClientName(primary.client_name)
      : "";
    if (presence.state === "ready" && clientName) {
      const base = `${clientName} ${t("agent_state_ready")}`;
      if (includeTool && primary?.current_tool) {
        return `${base} · ${t("agent_running_tool").replace("{tool}", primary.current_tool)}`;
      }
      return base;
    }
    if (presence.state === "connected" && clientName) {
      const base = `${clientName} ${t("agent_state_connected")}`;
      if (includeTool && primary?.current_tool) {
        return `${base} · ${t("agent_running_tool").replace("{tool}", primary.current_tool)}`;
      }
      return base;
    }
    if (presence.state === "configured_idle") {
      if (presence.has_connected_before) {
        const histFirst = Array.isArray(presence.historical_clients)
          ? presence.historical_clients.find(
              (c) => typeof c === "string" && !isSyntheticAgentClient(c)
            ) || ""
          : "";
        const rawLast =
          typeof presence.last_client_name === "string"
            ? presence.last_client_name.trim()
            : "";
        const lastRaw =
          rawLast && !isSyntheticAgentClient(rawLast) ? rawLast : histFirst;
        const lastLabel = lastRaw ? formatAgentClientName(lastRaw) : "AI Agent";
        return t("agent_state_standby").replace("{client}", lastLabel);
      }
      return t("agent_state_configured_idle");
    }
    return t("agent_state_unconnected");
  }

  private _renderAgentPresenceBadge(
    parent: HTMLElement,
    presence: AgentPresenceSnapshotDto,
    includeTool = false,
    opts?: { compactOverview?: boolean }
  ): HTMLElement {
    const clsMap: Record<AgentPresenceSnapshotDto["state"], string> = {
      unconnected: "pf-agent-badge pf-agent-badge--unconnected",
      configured_idle: "pf-agent-badge pf-agent-badge--configured-idle",
      connected: "pf-agent-badge pf-agent-badge--connected",
      ready: "pf-agent-badge pf-agent-badge--ready",
    };
    const badge = parent.createEl("span", {
      cls: clsMap[presence.state],
      attr: {
        role: "status",
        "data-pf-testid": "agent-status-badge",
        "data-agent-state": presence.state,
      },
    });
    if (presence.state === "connected" || presence.state === "ready") {
      badge.createEl("span", {
        cls: "pf-agent-pulse-dot",
        attr: { "aria-hidden": "true" },
      });
    }
    const isZhBadge = getActiveLang(this.app) === "zh";
    const text =
      opts?.compactOverview &&
      presence.state === "configured_idle" &&
      !presence.has_connected_before
        ? isZhBadge
          ? "已配置"
          : "Configured"
        : this._formatAgentPresenceBadgeText(presence, includeTool);
    badge.createEl("span", {
      cls: "pf-agent-badge-text",
      text,
    });
    return badge;
  }

  private _getAgentPresenceSentence(
    presence: AgentPresenceSnapshotDto
  ): string {
    const primary = presence.active_sessions[0];
    if (presence.state === "ready" && primary) {
      const client = formatAgentClientName(primary.client_name);
      const base = t("agent_overview_ready_sentence").replace(
        "{client}",
        client
      );
      return primary.current_tool
        ? `${base} · ${t("agent_running_tool").replace("{tool}", primary.current_tool)}`
        : base;
    }
    if (presence.state === "connected" && primary) {
      const client = formatAgentClientName(primary.client_name);
      const base = t("agent_overview_connected_sentence").replace(
        "{client}",
        client
      );
      return primary.current_tool
        ? `${base} · ${t("agent_running_tool").replace("{tool}", primary.current_tool)}`
        : base;
    }
    if (presence.state === "configured_idle") {
      if (presence.has_connected_before) {
        const histFirst = Array.isArray(presence.historical_clients)
          ? presence.historical_clients.find(
              (c) => typeof c === "string" && !isSyntheticAgentClient(c)
            ) || ""
          : "";
        const rawLast =
          typeof presence.last_client_name === "string"
            ? presence.last_client_name.trim()
            : "";
        const lastRaw =
          rawLast && !isSyntheticAgentClient(rawLast) ? rawLast : histFirst;
        const lastLabel = lastRaw ? formatAgentClientName(lastRaw) : "AI Agent";
        return t("agent_overview_standby_sentence").replace(
          "{client}",
          lastLabel
        );
      }
      const platforms =
        Array.isArray(presence.configured_platforms) &&
        presence.configured_platforms.length > 0
          ? presence.configured_platforms
              .filter(
                (p) => typeof p === "string" && !isSyntheticAgentClient(p)
              )
              .map((p) => AGENT_PLATFORM_LABELS[p] ?? formatAgentClientName(p))
              .join(", ") || "MCP"
          : "MCP";
      return t("agent_overview_configured_idle_sentence").replace(
        "{platforms}",
        platforms
      );
    }
    return t("agent_overview_unconnected_sentence");
  }

  private _renderAgentOnboardingBox(
    parent: HTMLElement,
    vaultBase: string,
    currentPlatform: string,
    isZh: boolean
  ): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    const binPath = this._resolvePreferredDaemonBin(vaultBase);
    const hubInfo = this._readSkillHubAndInstallCount();
    const fallbackPrompt = this._buildLocalOnboardingPrompt(
      vaultBase,
      binPath,
      hubInfo.hubDir,
      isZh
    );

    const box = parent.createDiv({
      cls: "pf-agent-onboarding-box",
      attr: { "data-pf-testid": "agent-onboarding-box" },
    });
    const copyCard = box.createDiv({ cls: "pf-agent-copy-card" });
    const copyInfo = copyCard.createDiv({ cls: "pf-agent-copy-card-info" });
    copyInfo.createEl("div", {
      cls: "pf-agent-copy-card-title",
      text: isZh
        ? "连接你的 AI 编程助手"
        : "Connect Your AI Research Assistant in 1 Click",
    });
    copyInfo.createEl("div", {
      cls: "pf-agent-copy-card-desc",
      text: t("agent_onboarding_preview_hint"),
    });
    const primaryActions = copyCard.createDiv({
      cls: "pf-agent-config-actions",
    });

    // Collapse the raw MCP/CLI prompt wall inside a clean disclosure
    const promptDetails = box.createEl("details", {
      cls: "pf-agent-prompt-details",
      attr: { "data-pf-testid": "agent-prompt-details" },
    });
    promptDetails.createEl("summary", {
      text: isZh
        ? "查看将要复制的完整指令（高级）"
        : "Preview full onboarding prompt (Advanced)",
    });
    const preview = promptDetails.createEl("textarea", {
      cls: "pf-agent-prompt-preview",
      attr: {
        readonly: "true",
        rows: "7",
        "aria-label": t("agent_copy_onboarding_primary"),
        "data-pf-testid": "agent-onboarding-prompt-preview",
      },
    }) as HTMLTextAreaElement;
    preview.value = fallbackPrompt;

    const liveDaemon = resolveNativeDaemonBinary({
      vaultPath: vaultBase,
    });
    const client = this._tryGetClient();
    if (liveDaemon && client && typeof client.agentOnboarding === "function") {
      const langCode = isZh ? "zh" : "en";
      void client
        .agentOnboarding(langCode, binPath)
        .then((res) => {
          if (res?.prompt && preview.isConnected) {
            preview.value = res.prompt;
          }
        })
        .catch(() => undefined);
    }

    const copyOnboardingBtn = renderActionButton(primaryActions, {
      label: t("agent_copy_onboarding_primary"),
      variant: "primary",
      onClick: () => {
        void (async () => {
          const cli = this.getClient();
          const curBinPath = this._resolvePreferredDaemonBin(vaultBase);
          const langCode = isZh ? "zh" : "en";
          if (!hubInfo.hubReady && typeof cli.skillSyncHub === "function") {
            try {
              await cli.skillSyncHub();
            } catch {
              // Best-effort Skill Hub hydration before generating onboarding prompt
            }
          }
          let promptText = preview.value || fallbackPrompt;
          const daemonBin = resolveNativeDaemonBinary({
            vaultPath: vaultBase,
          });
          if (daemonBin && typeof cli.agentOnboarding === "function") {
            try {
              const res = await cli.agentOnboarding(langCode, curBinPath);
              if (res?.prompt) {
                promptText = res.prompt;
                if (preview.isConnected) preview.value = promptText;
              }
            } catch {
              // Keep deterministic local prompt fallback
            }
          }
          try {
            await navigator.clipboard?.writeText(promptText);
            pfNotify(this, t("agent_onboarding_copied"), 6000);
          } catch {
            pfNotify(this, promptText, 8000);
          }
        })();
      },
    });
    copyOnboardingBtn.setAttribute(
      "data-pf-testid",
      "agent-copy-onboarding-btn"
    );
    renderActionButton(primaryActions, {
      label: t("agent_copy_mcp"),
      variant: "secondary",
      onClick: () => {
        void (async () => {
          const curBinPath = this._resolvePreferredDaemonBin(vaultBase);
          const fallback = this._buildLocalMcpConfig(
            vaultBase,
            currentPlatform,
            curBinPath
          );
          let copyText = fallback.text;
          let fileLabel = fallback.targetRel;
          const daemonBin = resolveNativeDaemonBinary({
            vaultPath: vaultBase,
          });
          if (daemonBin && typeof this.getClient().mcpConfig === "function") {
            try {
              const res = await this.getClient().mcpConfig(
                currentPlatform,
                curBinPath
              );
              copyText =
                res.toml_snippet || JSON.stringify(res.config_snippet, null, 2);
              fileLabel = res.target_relpath || fallback.targetRel;
            } catch {
              // Keep local snippet fallback
            }
          }
          try {
            await navigator.clipboard?.writeText(copyText);
            pfNotify(this, t("agent_mcp_copied").replace("{file}", fileLabel));
          } catch {
            pfNotify(this, copyText, 8000);
          }
        })();
      },
    });
  }

  _renderAgentDetail(containerEl: HTMLElement, opts?: InlineRenderOpts): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    if (!opts?.inline) {
      this._renderModuleDetailShell(containerEl, "agent");
    }
    this._refreshAgentPresenceOnce();
    if (
      !this._ocrUpgradesCheckedThisOpen &&
      typeof this.plugin?.checkAndMaybeAutoUpgradeOcr === "function"
    ) {
      this._ocrUpgradesCheckedThisOpen = true;
      void this.plugin.checkAndMaybeAutoUpgradeOcr({ autoStart: true });
    }
    const body = containerEl.createDiv({ cls: "pf-module-body" });

    const vaultBase = this._getVaultBasePath();
    const installedBin = this._resolvePreferredDaemonBin(vaultBase);
    const binReady = fs.existsSync(installedBin);
    const hubInfo = this._readSkillHubAndInstallCount();
    const isZh = (
      this.plugin.settings.language || langFromApp(this.app)
    ).startsWith("zh");
    const presence = this._getEffectiveAgentPresence();
    const primarySession = presence.active_sessions[0];

    // ── Live 4-State Poki Presence Card ──
    const presenceCard = body.createDiv({
      cls: "pf-agent-presence-card",
      attr: {
        "data-pf-testid": "agent-presence-card",
        "data-agent-state": presence.state,
      },
    });
    const presenceHead = presenceCard.createDiv({
      cls: "pf-agent-presence-head",
    });
    this._renderAgentPresenceBadge(presenceHead, presence, false);

    if (
      (presence.state === "connected" || presence.state === "ready") &&
      primarySession
    ) {
      const clientLabel = formatAgentClientName(primarySession.client_name);
      const metaParts = [clientLabel];
      if (primarySession.client_version) {
        metaParts.push(`v${primarySession.client_version}`);
      }
      if (presence.total_active > 1) {
        metaParts.push(
          isZh
            ? `共 ${presence.total_active} 个在线会话`
            : `${presence.total_active} active sessions`
        );
      }
      presenceHead.createEl("span", {
        cls: "pf-agent-presence-meta",
        text: metaParts.join(" · "),
      });
      if (primarySession.current_tool) {
        const toolEl = presenceCard.createDiv({
          cls: "pf-agent-tool-activity",
          attr: { "data-pf-testid": "agent-live-tool" },
        });
        toolEl.createEl("span", {
          cls: "pf-agent-pulse-dot",
          attr: { "aria-hidden": "true" },
        });
        toolEl.createEl("span", {
          text: t("agent_running_tool").replace(
            "{tool}",
            primarySession.current_tool
          ),
        });
      }
      if (presence.active_sessions.length > 1) {
        const sessionList = presenceCard.createDiv({
          cls: "pf-agent-sessions-list",
        });
        sessionList.createEl("div", {
          cls: "pf-agent-sessions-title",
          text: t("agent_active_sessions_title"),
        });
        for (const sess of presence.active_sessions) {
          const row = sessionList.createDiv({ cls: "pf-agent-session-row" });
          const name = formatAgentClientName(sess.client_name);
          const ver = sess.client_version ? ` v${sess.client_version}` : "";
          const tool = sess.current_tool
            ? ` · ${t("agent_running_tool").replace("{tool}", sess.current_tool)}`
            : "";
          row.createEl("span", { text: `● ${name}${ver}${tool}` });
        }
      }
    } else if (presence.state === "configured_idle") {
      const platforms =
        presence.configured_platforms &&
        presence.configured_platforms.length > 0
          ? presence.configured_platforms
              .map((p) => AGENT_PLATFORM_LABELS[p] ?? formatAgentClientName(p))
              .join(", ")
          : "MCP";
      presenceCard.createEl("p", {
        cls: "pf-agent-presence-sub",
        text: t("agent_configured_waiting_hint").replace(
          "{platforms}",
          platforms
        ),
      });
    } else {
      presenceCard.createEl("p", {
        cls: "pf-agent-presence-sub",
        text: this._getAgentPresenceSentence(presence),
      });
    }

    // ── Live Auto-Setup Progress Checklist (4 rows) ──
    const checklistState = presence.setup_checklist ?? {
      connected: false,
      instructions_injected: false,
      vault_reconciled: false,
      tools_ready: false,
    };
    const checklistCard = body.createDiv({
      cls: "pf-agent-checklist",
      attr: { "data-pf-testid": "agent-setup-checklist" },
    });
    checklistCard.createEl("div", {
      cls: "pf-agent-checklist-title",
      text: t("agent_checklist_title"),
    });
    const handshakeDetail =
      checklistState.connected && primarySession
        ? `${formatAgentClientName(primarySession.client_name)}${
            primarySession.client_version
              ? ` v${primarySession.client_version}`
              : ""
          }`
        : t("agent_check_1_waiting");
    const checklistRows: Array<{
      id: string;
      done: boolean;
      label: string;
      detail?: string;
    }> = [
      {
        id: "agent-check-1",
        done: Boolean(checklistState.connected),
        label: t("agent_check_1_handshake"),
        detail: handshakeDetail,
      },
      {
        id: "agent-check-2",
        done: Boolean(checklistState.instructions_injected),
        label: t("agent_check_2_instructions"),
      },
      {
        id: "agent-check-3",
        done: Boolean(checklistState.vault_reconciled),
        label: t("agent_check_3_reconciled"),
      },
      {
        id: "agent-check-4",
        done: Boolean(checklistState.tools_ready),
        label: t("agent_check_4_tools"),
      },
    ];
    for (const item of checklistRows) {
      const row = checklistCard.createDiv({
        cls: `pf-agent-check-item ${
          item.done
            ? "pf-agent-check-item--done"
            : "pf-agent-check-item--pending"
        }`,
        attr: {
          "data-pf-testid": item.id,
          "data-checked": item.done ? "true" : "false",
        },
      });
      row.createEl("span", {
        cls: "pf-agent-check-icon",
        text: item.done ? "✓" : "○",
        attr: { "aria-hidden": "true" },
      });
      const textWrap = row.createDiv({ cls: "pf-agent-check-text" });
      textWrap.createEl("span", {
        cls: "pf-agent-check-label",
        text: item.label,
      });
      if (item.detail) {
        textWrap.createEl("span", {
          cls: "pf-agent-check-detail",
          text: item.detail,
        });
      }
    }

    body.createEl("p", {
      cls: "caption",
      text: t("agent_external_cli_hint"),
    });

    if (presence.state === "connected" || presence.state === "ready") {
      const connectMoreDetails = body.createEl("details", {
        cls: "pf-adv-details",
      });
      connectMoreDetails.createEl("summary", {
        text: t("agent_connect_another"),
      });
      const connectMoreBody = connectMoreDetails.createDiv({
        cls: "pf-adv-body",
      });
      this._renderAgentOnboardingBox(
        connectMoreBody,
        vaultBase,
        "claude",
        isZh
      );
    } else {
      this._renderAgentOnboardingBox(body, vaultBase, "claude", isZh);
    }

    const facts = body.createDiv({ cls: "pf-module-facts" });
    const binFact = facts.createDiv({ cls: "pf-module-fact" });
    binFact.createEl("span", { text: t("agent_mcp_bin_label") });
    binFact.createEl("span", {
      text: binReady ? t("agent_mcp_bin_ready") : t("agent_mcp_bin_missing"),
    });

    // #16: registered clients, online sessions, and this vault's
    // availability are three different facts — one number must not mean
    // whichever happens to be non-zero (and installing a client is not
    // being connected to it).
    const installedFact = facts.createDiv({ cls: "pf-module-fact" });
    installedFact.createEl("span", { text: t("agent_fact_installed_label") });
    installedFact.createEl("span", {
      text: t("agent_fact_installed_value").replace(
        "{count}",
        String(hubInfo.installCount)
      ),
    });
    const sessionsFact = facts.createDiv({ cls: "pf-module-fact" });
    sessionsFact.createEl("span", { text: t("agent_fact_sessions_label") });
    sessionsFact.createEl("span", {
      text: t("agent_fact_sessions_value").replace(
        "{count}",
        String(presence.total_active)
      ),
    });
    const vaultFact = facts.createDiv({ cls: "pf-module-fact" });
    vaultFact.createEl("span", { text: t("agent_fact_vault_label") });
    vaultFact.createEl("span", {
      text: this._formatAgentPresenceBadgeText(presence, false),
    });

    const vaultSkillDirs = Array.from(
      new Set([".agents/skills", ...Object.values(AGENT_PLATFORM_SKILL_DIRS)])
    ).map((rel) => path.join(vaultBase, rel));
    const hasVaultSkills = vaultSkillDirs.some((dir) => {
      if (!fs.existsSync(dir)) return false;
      try {
        return fs
          .readdirSync(dir, { withFileTypes: true })
          .some(
            (entry) =>
              entry.isDirectory() &&
              fs.existsSync(path.join(dir, entry.name, "SKILL.md"))
          );
      } catch {
        return false;
      }
    });
    if (hasVaultSkills) {
      const skillsDetails = body.createEl("details", {
        cls: "pf-adv-details",
      });
      skillsDetails.createEl("summary", { text: t("md_agent_skills") });
      const skillsBody = skillsDetails.createDiv({ cls: "pf-adv-body" });
      this._renderSkillsList(skillsBody);
    }
  }

  /**
   * Database row of the Smart Retrieval info card — derived from the same
   * backend state machine (env.reason.code) and build progress
   * (env.details.build_state.status) that drive the status paragraph, so
   * the card can never contradict it.
   */
  _memoryDbStatusText(env: ProbeEnvelope, bsStatus: string): string {
    if (process.env.PF_INCLUDE_GALLERY === "0") return "";
    const rc = env.reason?.code ?? "";
    if (env.user_state === "ready") return t("sr_db_exists") || "Active";
    if (bsStatus === "running") return t("sr_db_building") || "Building";
    if (bsStatus === "interrupted")
      return t("sr_db_partial") || "Partially built";
    if (bsStatus === "failed") return t("sr_db_failed") || "Build failed";
    if (rc === "memory.db_missing") return t("sr_db_missing") || "Not built";
    if (rc === "memory.db_corrupt") return t("sr_db_corrupt") || "Corrupted";
    if (rc === "memory.index_stale") return t("sr_db_stale") || "Index stale";
    return t("sr_db_missing") || "Not built";
  }

  /** Render the Memory detail view matching prototype layout. */
  _renderMemoryDetail(containerEl: HTMLElement, opts?: InlineRenderOpts): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    if (!opts?.inline) {
      this._renderModuleDetailShell(containerEl, "memory", false);
    }
    const env =
      this._capabilityState?.memory ?? createUnknownEnvelope("memory");
    this._lastRenderedMemorySig = `${env.user_state}|${env.reason?.code ?? ""}|${env.activity_state ?? ""}|${this.plugin?.settings?.vector_db_provider_type ?? ""}|${Boolean(this.plugin?.settings?.local_embedding_enabled)}`;
    const body = containerEl.createDiv({ cls: "pf-module-body" });
    const reasonCode = env.reason?.code ?? "";
    const isZhMem = getActiveLang(this.app) === "zh";
    const isLocalMem =
      Boolean(this.plugin.settings.local_embedding_enabled) &&
      (this.plugin.settings.vector_db_provider_type || "").toLowerCase() ===
        "onnx_local";
    const client = this.getClient();
    const isOperationActive =
      typeof client?.isOperationActive === "function" &&
      client.isOperationActive();
    const activeOpId =
      typeof client?.activeOperationId === "string"
        ? client.activeOperationId.replace(/^action\./, "")
        : "";
    const isMemoryOpActive =
      isOperationActive &&
      (!activeOpId || /^(embed|memory)\./.test(activeOpId));
    const isRunning = env.activity_state === "running" || isMemoryOpActive;
    const localCardHandledReasons = new Set([
      "memory.vector_build_failed",
      "memory.vector_build_interrupted",
      "memory.vector_identity_changed",
      "memory.vector_publish_pending",
      "memory.db_missing",
      "memory.config_missing",
    ]);
    const suppressTopBuildAction =
      isLocalMem && !isRunning && localCardHandledReasons.has(reasonCode);

    // ── Status text: single source of truth ──
    let statusText: string | null = null;
    let statusClass = "setting-item-description";
    if (isRunning) {
      statusText = env.activity_label ?? t("cc_activity_running");
      statusClass = "pf-status-ok";
    } else if (reasonCode === "memory.index_stale") {
      statusText = isLocalMem
        ? isZhMem
          ? "文献库元数据已更新，点击刷新索引以对齐检索元数据（已有本地向量无需重算）。"
          : "Library metadata changed since last index build. Refresh metadata index (existing local vectors are preserved)."
        : (this._localizeReason(reasonCode, t("cc_module_memory")) ??
          env.reason?.text ??
          null);
      statusClass = "pf-status-warn";
    } else if (
      env.user_state === "ready" &&
      !suppressTopBuildAction &&
      !/rebuild|stale|identity|pending|missing/i.test(reasonCode)
    ) {
      statusText = t("md_retrieval_ready");
      statusClass = "pf-status-ok";
    } else if (!suppressTopBuildAction && env.user_state !== "ready") {
      statusText =
        this._localizeReason(reasonCode, t("cc_module_memory")) ??
        env.reason?.text ??
        null;
      statusClass = "pf-status-warn";
    }
    if (statusText) {
      body.createEl("p", { text: statusText, cls: statusClass });
    }

    // ── Primary action button: single source of truth ──
    if (isRunning) {
      if (isMemoryOpActive) {
        renderActionButton(body, {
          label: t("retrieval_stop"),
          onClick: () => {
            client.cancelActiveOperation();
          },
        });
      }
    } else if (!suppressTopBuildAction) {
      if (env.reason?.code === "memory.index_stale" && !env.action?.primary) {
        // Index behind the database: ready with an ordinary rebuild action.
        // A backend-named primary action still wins (the state machine owns
        // the wording) — this is only the ready-with-notice shape.
        renderActionButton(body, {
          label: isLocalMem
            ? isZhMem
              ? "刷新元数据索引"
              : "Refresh metadata index"
            : t("cc_action_rebuild_index") || "Rebuild index",
          onClick: () =>
            this._dispatchMemoryBuild("build", undefined, "memory.rebuild"),
        });
      } else if (
        env.action?.primary &&
        env.user_state !== "ready" &&
        env.user_state !== "not_enabled"
      ) {
        renderActionButton(body, {
          label: this._actionLabel(env.action.primary),
          onClick: () => this._dispatchModuleAction("memory", env),
        });
      }
    }
    // ── Info card (read-only status): details-driven ──
    // Every row comes from env.details (backend authority, same probe that
    // produced the status text) — never from plugin caches that can lag or
    // contradict the state machine (e.g. 811/811 built but "API Key not
    // configured").
    const panelDetails = env.details ?? {};
    const bsStatus = (panelDetails.build_state?.status as string) ?? "idle";
    const dbStatus = this._memoryDbStatusText(env, bsStatus);
    const backend = isZhMem ? "内置本地索引" : "Built-in local index";
    const apiKeyConfigured = Boolean(panelDetails.api_key_configured);
    const apiKeyStatus = isLocalMem
      ? t("local_embed_api_key_local_na")
      : apiKeyConfigured
        ? t("api_key_set") || "Configured"
        : t("api_key_missing") || "Not configured";

    const infoCard = body.createDiv({ cls: "pf-sr-info-card" });
    const rows: [string, string][] = [
      [t("sr_db_status") || "Database", dbStatus],
      [t("sr_backend") || "Backend", backend],
      [t("sr_api_key") || "API Key", apiKeyStatus],
    ];
    for (const [label, value] of rows) {
      const row = infoCard.createDiv({ cls: "pf-sr-info-row" });
      row.createEl("span", { cls: "pf-sr-info-label", text: label });
      row.createEl("span", { cls: "pf-sr-info-value", text: value });
    }

    // ── Configuration (Local ONNX primary, Cloud API collapsed when local is on) ──
    const cfgOpen = !isLocalMem && !apiKeyConfigured;
    this._renderLocalEmbeddingCard(body, isZhMem);
    const cfgSection = body.createDiv({ cls: "pf-sr-cfg" });
    const cfgHead = cfgSection.createEl("button", {
      cls: "pf-sr-cfg-head",
      attr: { type: "button", "aria-expanded": String(cfgOpen) },
    });
    cfgHead.createEl("span", {
      cls: "pf-sr-cfg-title",
      text: isLocalMem
        ? t("local_embed_cloud_toggle")
        : t("sr_config_label") || "\u914d\u7f6e",
    });
    const cfgIcon = cfgHead.createEl("span", {
      cls: "pf-sr-cfg-icon",
      text: cfgOpen ? "\u25bc" : "\u25b6",
    });
    const cfgBody = cfgSection.createDiv({ cls: "pf-sr-cfg-body" });
    cfgBody.classList.toggle("pf-is-hidden", !cfgOpen);
    cfgHead.addEventListener("click", () => {
      const open = !cfgBody.classList.contains("pf-is-hidden");
      cfgBody.classList.toggle("pf-is-hidden", open);
      cfgHead.setAttribute("aria-expanded", String(!open));
      cfgIcon.textContent = open ? "\u25b6" : "\u25bc";
    });

    // Preset selector at top of Memory config (class pf-sr-cfg-select preserves .pf-sr-cfg-input count = 3)
    const presetRow = cfgBody.createDiv({ cls: "pf-sr-cfg-row" });
    presetRow.createEl("label", {
      text: t("settings_provider_preset"),
      cls: "pf-sr-cfg-lbl",
    });
    const presetSel = presetRow.createEl("select", {
      cls: "pf-sr-cfg-select",
      attr: { "data-pf-testid": "sr-provider-preset-select" },
    }) as HTMLSelectElement;
    const curPreset = matchEmbeddingPresetId(
      this.plugin.settings.vector_db_api_base || "",
      this.plugin.settings.vector_db_api_model || ""
    );
    for (const p of EMBEDDING_PRESETS) {
      const opt = presetSel.createEl("option", {
        text: isZhMem ? p.labelZh : p.labelEn,
        attr: { value: p.id },
      });
      opt.selected = p.id === curPreset;
    }
    const srMetaBar = presetRow.createDiv({ cls: "pf-embed-meta-bar" });
    const srTraitEl = srMetaBar.createEl("span", { cls: "pf-embed-trait" });
    const srSignupLink = srMetaBar.createEl("a", {
      cls: "pf-express-help-link",
      attr: { target: "_blank", rel: "noopener noreferrer" },
    });
    const syncSrPresetMeta = (presetId: string) => {
      const pr =
        EMBEDDING_PRESETS.find((p) => p.id === presetId) ??
        EMBEDDING_PRESETS[0];
      srTraitEl.setText(isZhMem ? pr.traitZh : pr.traitEn);
      if (pr.signupUrl) {
        srSignupLink.classList.remove("pf-is-hidden");
        srSignupLink.setAttr("href", pr.signupUrl);
        srSignupLink.setText(
          isZhMem
            ? `获取 ${pr.shortLabelZh.split(" ·")[0]} 密钥 ↗`
            : `Get ${pr.shortLabelEn.split(" ·")[0]} key ↗`
        );
      } else {
        srSignupLink.classList.add("pf-is-hidden");
      }
    };
    syncSrPresetMeta(curPreset);

    // API Key — commit on Save button or blur/change (no mid-typing timer truncation)
    const kr = cfgBody.createDiv({ cls: "pf-sr-cfg-row" });
    kr.createEl("label", {
      text: t("feat_openai_key") || "API Key",
      cls: "pf-sr-cfg-lbl",
    });
    const ki = kr.createEl("input", {
      cls: "pf-sr-cfg-input",
      attr: {
        type: "password",
        "data-pf-testid": "sr-api-key-input",
        placeholder: apiKeyConfigured ? "\u2022\u2022\u2022\u2022" : "sk-...",
      },
    }) as HTMLInputElement;
    const commitApiKey = async () => {
      const v = ki.value.trim();
      if (!v || kSave.disabled) return;
      kSave.disabled = ki.disabled = true;
      try {
        if (!(await this._storeVectorDbCredential(v))) {
          pfNotify(this, t("settings_save_failed"));
          return;
        }
        ki.value = "";
        ki.placeholder = "\u2022\u2022\u2022\u2022";
        pfNotify(this, t("credential_saved_untested"));
        this._refreshAllReadModels({ background: true });
      } catch {
        pfNotify(this, t("settings_save_failed"));
      } finally {
        kSave.disabled = ki.disabled = false;
      }
    };
    const kSave = kr.createEl("button", {
      cls: "pf-sr-cfg-save-btn",
      text: t("api_key_save_btn") || t("config_save") || "Save",
      attr: { type: "button", "data-pf-testid": "sr-api-key-save" },
    });
    kSave.addEventListener("click", () => {
      void commitApiKey();
    });
    ki.addEventListener("change", () => {
      void commitApiKey();
    });

    // Base URL
    const br = cfgBody.createDiv({ cls: "pf-sr-cfg-row" });
    br.createEl("label", {
      text: t("feat_api_base_url") || "API Base URL",
      cls: "pf-sr-cfg-lbl",
    });
    const bi = br.createEl("input", {
      cls: "pf-sr-cfg-input",
      attr: {
        type: "text",
        "data-pf-testid": "sr-api-base-input",
        placeholder: "https://api.siliconflow.cn/v1",
      },
    }) as HTMLInputElement;
    bi.value = this.plugin.settings.vector_db_api_base || "";
    bi.addEventListener("change", () => {
      this._setVectorDbConfig("vector_db_api_base", bi);
    });

    const hasExistingVectors =
      env.user_state === "ready" ||
      Number(panelDetails.paper_count_index ?? 0) > 0;
    const initialModelVal =
      this.plugin.settings.vector_db_api_model || "text-embedding-3-small";
    const rebuildWarnEl = cfgBody.createEl("p", {
      cls: "pf-embed-inline-hint pf-is-hidden",
      text: isZhMem
        ? "提示：更换向量模型后，下次检索前点击上方「重建索引」即可对齐语义空间（不影响笔记和 OCR）。"
        : "Note: After switching models, rebuild the vector index once (notes & OCR stay untouched).",
    });

    // Model + on-demand model list probe
    const mr = cfgBody.createDiv({ cls: "pf-sr-cfg-row" });
    mr.createEl("label", {
      text: t("feat_api_model") || "Model",
      cls: "pf-sr-cfg-lbl",
    });
    const mrRow = mr.createDiv({ cls: "pf-embed-model-row" });
    const mi = mrRow.createEl("input", {
      cls: "pf-sr-cfg-input",
      attr: {
        type: "text",
        "data-pf-testid": "sr-api-model-input",
        placeholder: "BAAI/bge-m3",
      },
    }) as HTMLInputElement;
    mi.value = initialModelVal;
    mi.addEventListener("change", () => {
      this._setVectorDbConfig("vector_db_api_model", mi);
      if (hasExistingVectors && mi.value.trim() !== initialModelVal) {
        rebuildWarnEl.classList.remove("pf-is-hidden");
      }
    });
    const srFetchBtn = mrRow.createEl("button", {
      cls: "pf-btn pf-btn-secondary",
      text: isZhMem ? "拉取模型" : "Fetch models",
      attr: { type: "button", "data-pf-testid": "sr-fetch-models-btn" },
    });
    const srFetchedSlot = mr.createDiv({
      cls: "pf-embed-fetched-chips pf-is-hidden",
    });
    srFetchBtn.addEventListener("click", () => {
      srFetchBtn.disabled = true;
      srFetchedSlot.classList.remove("pf-is-hidden");
      srFetchedSlot.textContent = isZhMem ? "正在探测…" : "Probing…";
      void this.getClient()
        .embedListModels(bi.value.trim() || undefined)
        .then((res) => {
          srFetchedSlot.textContent = "";
          const picks =
            res.embedding_models.length > 0 ? res.embedding_models : res.models;
          if (!res.reachable || picks.length === 0) {
            srFetchedSlot.createEl("span", {
              cls: "pf-embed-inline-hint",
              text: isZhMem
                ? "未拉取到向量模型列表，可直接手填模型名。"
                : "No model list returned; enter model name manually.",
            });
            return;
          }
          for (const id of picks.slice(0, 8)) {
            const c = srFetchedSlot.createEl("button", {
              cls: `pf-express-preset-chip${mi.value.trim() === id ? " is-active" : ""}`,
              text: id,
              attr: { type: "button" },
            });
            c.addEventListener("click", () => {
              mi.value = id;
              this._setVectorDbConfig("vector_db_api_model", mi);
              if (hasExistingVectors && id !== initialModelVal) {
                rebuildWarnEl.classList.remove("pf-is-hidden");
              }
            });
          }
        })
        .catch(() => {
          srFetchedSlot.textContent = "";
          srFetchedSlot.createEl("span", {
            cls: "pf-embed-inline-hint",
            text: isZhMem
              ? "探测失败，可手填模型名。"
              : "Probe failed; enter manually.",
          });
        })
        .finally(() => {
          srFetchBtn.disabled = false;
        });
    });

    const note = cfgBody.createDiv({ attr: { "aria-live": "polite" } });
    presetSel.addEventListener("change", () => {
      void (async () => {
        const picked = EMBEDDING_PRESETS.find((p) => p.id === presetSel.value);
        if (!picked || picked.id === "custom") return;
        presetSel.disabled = true;
        const ok = await this._switchVector(picked);
        presetSel.disabled = false;
        if (!ok) {
          presetSel.value = curPreset;
          return;
        }
        syncSrPresetMeta(picked.id);
        bi.value = picked.baseUrl;
        mi.value = picked.model;
        note.textContent = t(
          picked.id === "local_onnx"
            ? "local_embed_switch_local_note"
            : "local_embed_switch_cloud_note"
        );
        if (hasExistingVectors && picked.model !== initialModelVal)
          rebuildWarnEl.classList.remove("pf-is-hidden");
        if (this.containerEl?.contains(cfgBody)) this.refreshIfOpen();
      })();
    });

    // Live connectivity & vector dimension check right in the panel
    const testRow = cfgBody.createDiv({
      cls: "pf-sr-cfg-row pf-test-conn-row",
    });
    const testBtn = testRow.createEl("button", {
      cls: "pf-btn pf-btn-secondary",
      text: t("settings_test_embed_btn"),
      attr: { type: "button", "data-pf-testid": "sr-test-conn-btn" },
    });
    const testOut = testRow.createEl("span", {
      cls: "pf-test-conn-status",
      text: "",
    });
    testBtn.addEventListener("click", () => {
      const isZhNow = getActiveLang(this.app) === "zh";
      testBtn.disabled = true;
      testOut.textContent = t("settings_probing");
      void this.getClient()
        .embedTestConnection()
        .then((res) => {
          testOut.className = "pf-test-conn-status is-ok";
          testOut.textContent =
            "✓ " +
            t("settings_embed_connected")
              .replace("{model}", String(res.model))
              .replace("{dim}", String(res.dimension))
              .replace("{ms}", String(res.latency_ms));
        })
        .catch((err) => {
          testOut.className = "pf-test-conn-status is-err";
          testOut.textContent =
            "✗ " +
            formatProviderConnectionError(
              String(err?.message || err),
              "embed",
              isZhNow
            );
        })
        .finally(() => {
          testBtn.disabled = false;
        });
    });

    // Advanced compatibility toggle collapsed by default (beginners never need SDK vs requests)
    const advClientDetails = cfgBody.createEl("details", {
      cls: "pf-adv-inline-details",
    });
    advClientDetails.createEl("summary", {
      text: t("settings_adv_api_mode"),
    });
    const pr = advClientDetails.createDiv({ cls: "pf-sr-cfg-row" });
    pr.createEl("label", {
      text: t("mem_provider_type_label") || "API Client Mode",
      cls: "pf-sr-cfg-lbl",
    });
    const pi = pr.createEl("select", {
      cls: "pf-sr-cfg-select",
      attr: { "data-pf-testid": "sr-provider-type-select" },
    }) as HTMLSelectElement;
    for (const [val, label] of [
      ["openai_sdk", isZhMem ? "标准模式（推荐）" : "Standard (Recommended)"],
      [
        "requests",
        isZhMem
          ? "兼容直连（适合代理/中转）"
          : "Direct HTTP (for proxies / gateways)",
      ],
    ]) {
      const opt = pi.createEl("option", { text: label, attr: { value: val } });
      opt.selected =
        (this.plugin.settings.vector_db_provider_type || "openai_sdk") === val;
    }
    pi.addEventListener("change", () => {
      this._setVectorDbConfig("vector_db_provider_type", pi);
    });

    // ── Impact box (when action needed) ──
    // Same wording as the status paragraph — the backend reason is the
    // single explanation; no per-reasonCode copy that can drift (e.g.
    // "schema outdated" shown for a corrupt DB or a changed embedding
    // config).
    if (
      env.capability_state === "needs_action" &&
      env.user_state !== "not_enabled"
    ) {
      const impact = body.createDiv({ cls: "pf-sr-impact-box" });
      impact.createEl("strong", {
        text: t("cc_badge_action_required") || "Action Required",
      });
      const impactText =
        this._localizeReason(env.reason?.code ?? "", t("cc_module_memory")) ??
        env.reason?.text ??
        t("sr_impact_db_missing");
      impact.createEl("p", { text: impactText });
    }

    // ── Advanced Status (collapsible, detailed diagnostics) ──
    const details = body.createEl("details", { cls: "pf-sr-diagnostics" });
    details.createEl("summary", {
      text: t("cc_diagnostic_toggle") || "Advanced Status",
    });
    const diagBody = details.createDiv({ cls: "pf-sr-diagnostics-body" });

    // ── Debug trace: the client-side boundary log (metadata only) ──
    new Setting(diagBody)
      .setName("Debug trace")
      .setDesc(
        "Log every client↔backend operation (command, ok, duration, epoch, error code — never stdin/env/values) to the console. The last 200 records stay in memory for copying."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.debug_trace === true)
          .onChange(async (value) => {
            this.plugin.settings.debug_trace = value;
            setTraceEnabled(value);
            await this.plugin.saveSettings();
          })
      )
      .addButton((btn) =>
        btn.setButtonText("Copy").onClick(() => {
          const text = dumpTrace();
          void navigator.clipboard?.writeText(text || "(trace is empty)");
          pfNotify(
            this,
            text
              ? `Copied ${text.split("\n").length} trace lines`
              : "Trace is empty"
          );
        })
      )
      .addButton((btn) =>
        btn.setButtonText(t("dash_btn_clear")).onClick(() => {
          clearTrace();
          pfNotify(this, t("settings_trace_cleared"));
        })
      );

    const vp = this._getVaultBasePath();
    const baseUrl = this.plugin.settings.vector_db_api_base || "-";

    const tbl = diagBody.createEl("table", { cls: "pf-diag-table" });
    const diagRows = new Map<string, HTMLTableRowElement>();
    const setRow = (label: string, value: string) => {
      if (!diagRows.has(label)) {
        const tr = tbl.createEl("tr");
        tr.createEl("td", { cls: "pf-diag-label", text: label });
        const vd = tr.createEl("td", { cls: "pf-diag-value" });
        diagRows.set(label, tr);
        vd.textContent = value;
        return;
      }
      const vd = diagRows.get(label)!.children[1] as HTMLTableCellElement;
      vd.textContent = value;
    };

    setRow("FTS5 Papers", "…");
    setRow("FTS5 Fresh", "…");
    setRow("Needs Rebuild", "…");
    setRow("", ""); // spacer
    setRow("Vector Backend", "vec0 (sqlite-vec)");
    setRow("Vector Model", "…");
    setRow("Vector Mode", "…");
    setRow("Vector Dimension", "…");
    setRow("Base URL", baseUrl);
    // #161/R: detail rows come from the typed read-model queries — the
    // plugin never reads snapshot files.
    if (vp) {
      void this.getClient()
        .memoryStatus()
        .then((d) => {
          setRow("FTS5 Papers", String(d?.paper_count_db ?? "?"));
          setRow("FTS5 Fresh", d?.fresh ? "Yes" : "Stale");
          setRow("Needs Rebuild", d?.needs_rebuild ? "Yes" : "No");
        })
        .catch(() => undefined);
      void this.getClient()
        .embedStatus()
        .then((d) => {
          setRow("Vector Model", String(d?.model ?? "-"));
          setRow("Vector Mode", String(d?.mode ?? "-"));
          setRow("Body Chunks", String(d?.body_chunk_count ?? 0));
          setRow("Object Chunks", String(d?.object_chunk_count ?? 0));
          setRow("Total Chunks", String(d?.total_chunks ?? 0));
          const bs = d?.build_state ?? undefined;
          setRow("Build Status", String(bs?.status ?? "-"));
          setRow("Build Progress", `${bs?.current ?? "?"}/${bs?.total ?? "?"}`);
        })
        .catch(() => undefined);
    }
    setRow("", ""); // spacer
    setRow("Capability State", env.capability_state);
    setRow("Severity", env.severity);
    setRow("Reason Code", reasonCode);
  }

  /** User-first Storage & Trash panel (Apple Storage + Zotero Trash style); internal developer breakdown is tucked behind a collapsed <details>. */
  private _renderStorageSection(parent: HTMLElement): void {
    if (this.plugin?.settings?.language) {
      setLanguage(this.app, this.plugin.settings.language);
    }
    this._storageExplorerHandle?.destroy();
    this._storageExplorerHandle = null;

    const vp = this._getVaultBasePath();
    let client: PaperForgeClient | null = null;
    try {
      client = typeof this.getClient === "function" ? this.getClient() : null;
    } catch {
      client = null;
    }
    const api = client as unknown as StorageApiClient | null;

    const section = parent.createDiv({
      cls: "pf-storage-section",
      attr: { "data-pf-testid": "storage-lifecycle-panel" },
    });

    if (
      !vp ||
      (typeof api?.storageReport !== "function" &&
        typeof api?.storageSnapshot !== "function")
    ) {
      const head = section.createDiv({ cls: "pf-storage-header" });
      new Setting(head).setName(t("storage_heading")).setHeading();
      section.createEl("p", {
        cls: "setting-item-description",
        text: t("storage_no_client_desc"),
      });
      return;
    }

    const initialRefresh = this._storageForceRefreshOnce;
    this._storageForceRefreshOnce = false;
    const rawApi = api!;
    const wrappedApi: StorageApiClient =
      typeof rawApi.storageSnapshot === "function"
        ? {
            storageSnapshot: (refresh = false) => {
              const now = Date.now();
              if (refresh) {
                this._storageSnapshotCache = null;
                this._storageSnapshotInflight = null;
              } else if (
                this._storageSnapshotCache &&
                now - this._storageSnapshotCache.ts < 5_000
              ) {
                return Promise.resolve(this._storageSnapshotCache.data);
              } else if (this._storageSnapshotInflight) {
                return this._storageSnapshotInflight;
              }
              const p = rawApi.storageSnapshot!(refresh)
                .then((data) => {
                  if (data && typeof data === "object") {
                    this._storageSnapshotCache = { data, ts: Date.now() };
                  }
                  return data;
                })
                .finally(() => {
                  if (this._storageSnapshotInflight === p) {
                    this._storageSnapshotInflight = null;
                  }
                });
              this._storageSnapshotInflight = p;
              return p;
            },
            ...(typeof rawApi.storageReport === "function"
              ? {
                  storageReport: (refresh = false) => {
                    if (
                      !refresh &&
                      this._storageSnapshotCache &&
                      Date.now() - this._storageSnapshotCache.ts < 5_000
                    ) {
                      return Promise.resolve(this._storageSnapshotCache.data);
                    }
                    return rawApi.storageReport!(refresh);
                  },
                }
              : {}),
            ...(typeof rawApi.storageBrowse === "function"
              ? { storageBrowse: (p) => rawApi.storageBrowse!(p) }
              : {}),
            ...(typeof rawApi.storageTrashItems === "function"
              ? { storageTrashItems: (p) => rawApi.storageTrashItems!(p) }
              : {}),
            ...(typeof rawApi.storageOpStart === "function"
              ? {
                  storageOpStart: (p) => {
                    this._storageSnapshotCache = null;
                    return rawApi.storageOpStart!(p);
                  },
                }
              : {}),
            ...(typeof rawApi.storageOpCancel === "function"
              ? { storageOpCancel: (id) => rawApi.storageOpCancel!(id) }
              : {}),
            ...(typeof rawApi.storageOpStatus === "function"
              ? { storageOpStatus: () => rawApi.storageOpStatus!() }
              : {}),
            ...(typeof rawApi.storageCompact === "function"
              ? {
                  storageCompact: (a, f) => {
                    this._storageSnapshotCache = null;
                    return rawApi.storageCompact!(a, f);
                  },
                }
              : {}),
            ...(typeof rawApi.storageTrashPurge === "function"
              ? {
                  storageTrashPurge: (o) => {
                    this._storageSnapshotCache = null;
                    return rawApi.storageTrashPurge!(o);
                  },
                }
              : {}),
            ...(typeof rawApi.storageTrashRestore === "function"
              ? {
                  storageTrashRestore: (id) => {
                    this._storageSnapshotCache = null;
                    return rawApi.storageTrashRestore!(id);
                  },
                }
              : {}),
            ...(typeof rawApi.storageCacheQuarantine === "function"
              ? {
                  storageCacheQuarantine: (a, r) => {
                    this._storageSnapshotCache = null;
                    return rawApi.storageCacheQuarantine!(a, r);
                  },
                }
              : {}),
            ...(typeof rawApi.storageBackupsQuarantine === "function"
              ? {
                  storageBackupsQuarantine: (a) => {
                    this._storageSnapshotCache = null;
                    return rawApi.storageBackupsQuarantine!(a);
                  },
                }
              : {}),
          }
        : rawApi;
    this._storageExplorerHandle = mountStorageExplorer(section, {
      app: this.app,
      api: wrappedApi,
      vaultStore: this.plugin?.vaultStore,
      initialRefresh,
      resolvePaperTitle: (key) => this._resolvePaperTitle(key),
      onOpenPaper: (key) => {
        const h = this.plugin as unknown as {
          openPaperPdf?: (k: string) => void;
          openOcrDiagnostic?: (k: string) => void;
        };
        if (typeof h?.openPaperPdf === "function") h.openPaperPdf(key);
        else h?.openOcrDiagnostic?.(key);
      },
      onRunOcrForKeys: (keys) => {
        void this._runOcrForKeys(keys, { mode: "run" });
      },
      onActiveOpChange: (op) => {
        this._storageActiveOp = op;
      },
    });
  }
  /** Dispatch a backend action command through exact (verb, command) allowlist (Issue #78). */
  _dispatchModuleAction(mod: CapabilityModule, env: ProbeEnvelope): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") {
      if (env.action?.primary?.action_id === "help.restore") {
        this._downloadNativeEngine();
      } else {
        this._probeModule(mod);
      }
      return;
    }
    const primary = env.action?.primary;
    if (!primary) {
      this._probeModule(mod);
      return;
    }
    if (primary.action_id === "ocr.run") {
      this._dispatchOcrAction("run");
      return;
    }

    // Destructive confirmation -> accessible modal (Issue #80)
    // Policy comes from Python; this switch only localizes presentation for
    // the two remote media actions.
    if (primary.safety_class !== "safe" && primary.confirmation_required) {
      const title =
        primary.action_id === "ocr.run"
          ? t("ocr_run_confirm_title")
          : primary.action_id === "embed.build"
            ? t("embed_rebuild_title")
            : primary.label;
      const effectLabel =
        primary.action_id === "ocr.run"
          ? t("ocr_run_confirm_body")
          : primary.action_id === "embed.build"
            ? t("embed_rebuild_body")
            : (((primary.replacement_facts || []).join("; ") ||
                primary.confirmation_prompt) ??
              t("confirmation_default_effect"));
      new PaperForgeConfirmModal(this.app, { title, effectLabel }, () =>
        this._runAllowedDispatch(mod, primary, env)
      ).open();
      return;
    }

    this._runAllowedDispatch(mod, primary, env);
  }

  private _runAllowedDispatch(
    mod: CapabilityModule,
    primary: ActionPrimary,
    env: ProbeEnvelope
  ): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    // T8 (#169): dispatch is TYPED by action_id/verb — the backend
    // `command` string is retired; no (verb, command) table exists.
    const verb = primary.verb;
    const actionId = primary.action_id;

    if (verb === "setup" || verb === "set_config") {
      if (actionId === "help.restore") {
        this._downloadNativeEngine();
        return;
      }
      if (mod === "library") {
        this._startSetupJourney(2);
      } else {
        this._startSetupJourney(mod === "ocr" || mod === "memory" ? 3 : 1);
      }
      return;
    }

    if (verb === "probe") {
      this._probeModule(mod);
      return;
    }

    if (verb === "update") {
      if (actionId === "foundation.update") {
        this._downloadNativeEngine();
        return;
      }
      this._probeModule(mod);
      return;
    }

    if (
      (verb === "install" || actionId === "installation.install_runtime") &&
      mod === "installation"
    ) {
      this._downloadNativeEngine();
      return;
    }

    if (verb === "repair" || actionId === "foundation.repair") {
      this._runRepairAction();
      return;
    }

    if (verb === "install" && actionId === "memory.install_vector_deps") {
      this._downloadNativeEngine();
      return;
    }

    if (mod === "library") {
      if (verb === "sync" || actionId === "library.sync") {
        this._runManualSync();
        return;
      }
    } else if (mod === "ocr") {
      // #223: an action ID the Probe emits must win over the generic verb. The
      // Probe sends `ocr.rebuild_derived` with verb "run" and `ocr.diagnose`
      // with the same "investigate" verb as `ocr.report_issue`, so verb-only
      // ordering routed both to the wrong handler.
      if (actionId === "ocr.rebuild_derived") {
        this._dispatchOcrAction("rebuild");
        return;
      }
      if (actionId === "ocr.diagnose") {
        // Declared "diagnostics report (verb 'investigate')" — the privacy-safe
        // support diagnostic, not the issue-draft flow.
        this._buildAndCopyDiagnostic();
        return;
      }
      if (verb === "run" || actionId === "ocr.run") {
        this._dispatchOcrAction("run");
        return;
      }
      if (verb === "rebuild_derived" || actionId === "ocr.rebuild_derived") {
        this._dispatchOcrAction("rebuild");
        return;
      }
      if (verb === "investigate") {
        const draft = buildRedactedDraft(
          env.reason.code,
          env.action?.primary?.scope_count ?? 0
        );
        new PaperForgeIssueDraftModal(
          this.app,
          draft,
          "https://github.com/LLLin000/PaperForge/issues/new"
        ).open();
        return;
      }
    } else if (mod === "memory") {
      if (verb === "run" || verb === "rebuild_index") {
        // embed.build / embed.resume (probe: missing/failed/interrupted
        // vector index) → remote embed rebuild/resume; memory.upgrade_backend
        // → ChromaDB→sqlite-vec migration; memory.build / memory.rebuild →
        // the local memory build.
        if (actionId === "embed.build") {
          this._dispatchMemoryBuild("embed", "force", "embed.build");
        } else if (actionId === "embed.resume") {
          this._dispatchMemoryBuild("embed", "resume", "embed.resume");
        } else if (
          actionId === "memory.build" ||
          actionId === "memory.rebuild"
        ) {
          // probe-owned legal local memory actions — exact ID, no substitution
          this._dispatchMemoryBuild("build", undefined, actionId);
        } else if (actionId === "memory.upgrade_backend") {
          this._runBackendMigration();
        } else {
          // fail-closed: never substitute an unknown memory action (#05 corrective)
          pfNotify(
            this,
            (t("action_unknown_pair") || "Unknown action: {verb}").replace(
              "{verb}",
              actionId || verb
            ),
            5000
          );
          this._probeModule(mod);
          return;
        }
        return; // dispatched run/rebuild_index — never fall through to unknown-pair probe
      }
      if (verb === "restore_backup" || actionId === "memory.restore_backup") {
        void this.getClient()
          .memoryRestoreBackup()
          .then(() => pfNotify(this, t("memory_restore_done")))
          .catch((error: unknown) => {
            pfNotify(
              this,
              t("memory_restore_failed").replace(
                "{error}",
                error instanceof Error ? error.message : "Unknown error"
              ),
              6000
            );
          })
          .finally(() => {
            this._refreshAllReadModels();
          });
        return;
      }
    }

    // Unknown pair → Notice + re-probe
    pfNotify(
      this,
      (t("action_unknown_pair") || "Unknown action: {verb}").replace(
        "{verb}",
        verb
      ),
      5000
    );
    this._probeModule(mod);
  }

  /** #174 RC: ChromaDB -> sqlite-vec backend migration (embed migrate). */
  _runBackendMigration(): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    void this.getClient()
      .embedMigrate()
      .then(() => {
        pfNotify(this, t("migrate_done") || "Backend migrated to sqlite-vec");
        this._refreshAllReadModels();
      })
      .catch((err: Error) => {
        pfNotify(
          this,
          (t("migrate_failed") || "Backend migration failed") +
            ": " +
            (err.message || "unknown error")
        );
        this._refreshAllReadModels();
      });
  }

  /** #223: dispatch foundation.repair through the action runner.
   * Registered action, same shape as foundation.update: the confirm modal
   * already ran (destructive + confirmation_required) and Python's
   * perform_repair owns policy, while the client's OperationLock owns the
   * single active operation. */
  _runRepairAction(): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    void this.getClient()
      .runAction({
        action_id: "foundation.repair",
        scope: { kind: "all" },
        confirm: "foundation.repair",
      })
      .then((result) => {
        if (result.ok) {
          pfNotify(this, t("repair_done") || "PaperForge runtime repaired");
        } else {
          const reason =
            typeof result.payload?.availability_reason === "string"
              ? result.payload.availability_reason
              : "操作未完成，请重试或复制诊断信息";
          pfNotify(
            this,
            (t("repair_failed") || "Repair failed") + ": " + reason
          );
        }
        this._refreshAllReadModels();
      })
      .catch((err: Error) => {
        pfNotify(
          this,
          (t("repair_failed") || "Repair failed") + ": " + err.message
        );
        this._refreshAllReadModels();
      });
  }

  private _scheduleOcrProgressRefresh(): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    const now = Date.now();
    if (now - this._lastOcrProgressRefreshAt >= 200) {
      this._lastOcrProgressRefreshAt = now;
      if (this._ocrProgressRefreshTimer) {
        clearTimeout(this._ocrProgressRefreshTimer);
        this._ocrProgressRefreshTimer = null;
      }
      this.refreshTaskProgress();
      return;
    }
    if (!this._ocrProgressRefreshTimer) {
      this._ocrProgressRefreshTimer = setTimeout(
        () => {
          this._ocrProgressRefreshTimer = null;
          this._lastOcrProgressRefreshAt = Date.now();
          this.refreshTaskProgress();
        },
        200 - (now - this._lastOcrProgressRefreshAt)
      );
    }
  }

  private _isOcrBlockedByActiveOp(): string | null {
    if (process.env.PF_INCLUDE_GALLERY === "0") return null;
    const client = this.getClient();
    const activeOp =
      typeof client?.activeOperationId === "string"
        ? client.activeOperationId.replace(/^action\./, "")
        : "";
    if (
      typeof client?.isOperationActive === "function" &&
      client.isOperationActive()
    ) {
      return activeOp || "ocr";
    }
    const tasks: ActiveBackgroundTask[] =
      this.plugin?.getActiveBackgroundTasks?.() ?? [];
    const conflicting = tasks.find((task) =>
      /^(ocr|index|upgrade\.heal)/.test(String(task.kind || ""))
    );
    return conflicting ? String(conflicting.kind) : null;
  }

  _runOcrForKeys(keys: string[], opts?: { mode?: "run" | "redo" }): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    if (keys.length === 0) return;
    const runMode = opts?.mode ?? "redo";
    const report = this.plugin?._ocrUpgradesReport;
    if (report?.plan_complete === false) {
      pfNotify(this, t("ocr_plan_incomplete"), 6000);
      return;
    }
    const states = report?.paper_states ?? {};
    const blocked = keys.filter((k) => ocrStateBlocksRun(states[k], runMode));
    if (blocked.length > 0) {
      const reason =
        states[blocked[0]]?.reason || states[blocked[0]]?.state || "";
      pfNotify(
        this,
        (t("ocr_state_blocked_dispatch") || "")
          .replace("{keys}", blocked.slice(0, 3).join(", "))
          .replace("{reason}", reason),
        6000
      );
      keys = keys.filter((k) => !blocked.includes(k));
      if (keys.length === 0) return;
    }
    const client = this.getClient();
    if (this._isOcrBlockedByActiveOp()) {
      pfNotify(this, t("ocr_already_running"));
      return;
    }
    new PaperForgeConfirmModal(
      this.app,
      {
        title: t("ocr_ws_detail_re_extract"),
        effectLabel: `${t("ocr_scope_papers")} (${keys.length}): ${keys.join(", ")}. ${t("ocr_run_confirm_body")}`,
      },
      () => {
        this.plugin._ocrProgress = {
          current: 0,
          total: keys.length,
          key: keys[0] ?? "",
        };
        this.display();
        void client
          .runAction(
            {
              action_id: "ocr.run",
              scope: { kind: "papers", keys },
              confirm: "ocr.run",
              ...(runMode === "redo" ? { redo: true } : {}),
            },
            {
              onEvent: (event) => {
                if (
                  event.event !== "progress" ||
                  typeof event.current !== "number"
                ) {
                  return;
                }
                const current = Number(event.current);
                if (current <= this.plugin._ocrProgress.current) return;
                this.plugin._ocrProgress = {
                  current,
                  total: Number(event.total ?? keys.length),
                  key: String(event.item_id ?? this.plugin._ocrProgress.key),
                };
                this._scheduleOcrProgressRefresh();
              },
            }
          )
          .then((result) => {
            if (this._ocrProgressRefreshTimer) {
              clearTimeout(this._ocrProgressRefreshTimer);
              this._ocrProgressRefreshTimer = null;
            }
            pfNotify(
              this,
              result.ok ? t("ocr_run_complete") : t("ocr_failed_notice")
            );
            void this.plugin.checkAndMaybeAutoUpgradeOcr?.({
              autoStart: false,
              forceRefresh: true,
            });
            this._refreshAllReadModels();
            this.display();
          })
          .catch((err: Error) => {
            pfNotify(
              this,
              (t("repair_failed") || "Repair failed") + ": " + err.message
            );
            this._refreshAllReadModels();
            this.display();
          });
      }
    ).open();
  }

  /** Dispatch OCR actions through the shared PaperForgeClient (#07 step 3):
   * the same canonical action registry, #137 NDJSON progress, availability
   * gating, and cooperative Stop the OCR Workspace uses — no second
   * child-process owner. */
  _dispatchOcrAction(mode: "run" | "rebuild"): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    if (mode === "run" && typeof this.plugin.requestOcrRun === "function") {
      // The probe-owned confirmation already ran in _dispatchModuleAction.
      this.plugin.requestOcrRun(true);
      return;
    }
    const client = this.getClient();
    const blockedOp = this._isOcrBlockedByActiveOp();
    if (blockedOp) {
      const isZhBusy = getActiveLang(this.app) === "zh";
      if (blockedOp.startsWith("ocr.rebuild")) {
        pfNotify(
          this,
          isZhBusy
            ? "本地结构修复正在运行中，请稍候完成。"
            : "Local artifact repair is already running."
        );
      } else if (blockedOp.startsWith("ocr")) {
        pfNotify(this, t("ocr_already_running"));
      } else {
        pfNotify(
          this,
          isZhBusy
            ? `当前有互斥任务正在运行（${blockedOp}），请等待完成后再试。`
            : `A conflicting task (${blockedOp}) is running. Wait for it to finish.`
        );
      }
      return;
    }

    const labelMap: Record<string, string> = {
      run: t("ocr_activity_run"),
      rebuild: t("ocr_activity_rebuild"),
    };

    // Set envelope activity overlay without changing capability/severity/reason
    const envelopes = this._capabilityState ?? {};
    if (envelopes["ocr"]) {
      envelopes["ocr"].activity_state = "running";
      envelopes["ocr"].activity_label =
        labelMap[mode] || t("cc_activity_running");
      envelopes["ocr"].activity_progress = null;
    }
    this.plugin._ocrProgress = { current: 0, total: 0, key: "" };
    this.display();

    const completeNotice: Record<string, string> = {
      run: t("ocr_run_complete"),
      rebuild: t("ocr_local_upgrade_complete"),
    };

    // #99 owner decision: redo is internal-only — the registry has no
    // `ocr.redo` primary and the thin client never encodes one. A stale
    // `ocr.redo` envelope falls through to the unknown-pair fail-closed
    // re-probe in _runAllowedDispatch; the user-facing Redo affordance in
    // the OCR Workspace uses the canonical `ocr.run` descriptor.
    const actionId = mode === "rebuild" ? "ocr.rebuild_derived" : "ocr.run";
    const request: ActionRequest = {
      action_id: actionId,
      scope: { kind: "all" },
      confirm: actionId,
      ...(mode === "rebuild" ? { follow: "auto" } : {}),
    };
    let sawCancelled = false;
    const failedKeys: string[] = [];
    let skippedCount = 0;
    client
      .runAction(request, {
        onEvent: (event) => {
          if (event.event === "cancelled") sawCancelled = true;
          if (
            event.event === "start" ||
            event.event === "phase" ||
            event.event === "progress" ||
            event.event === "item_result"
          ) {
            this.plugin._ocrProgress = {
              current: Number(
                event.current ?? this.plugin._ocrProgress.current
              ),
              total: Number(event.total ?? this.plugin._ocrProgress.total),
              key: String(event.item_id ?? this.plugin._ocrProgress.key),
            };
            if (event.event === "item_result") {
              if (
                event.status === "succeeded" ||
                event.status === "noop" ||
                event.status === "done" ||
                event.status === "done_degraded" ||
                event.status === "ok"
              ) {
                // settled fine
              } else if (event.status === "skipped") {
                skippedCount += 1;
              } else {
                failedKeys.push(String(event.item_id ?? ""));
              }
            }
            if (envelopes["ocr"]) {
              envelopes["ocr"].activity_progress = {
                current: this.plugin._ocrProgress.current,
                total: this.plugin._ocrProgress.total,
              };
            }
            this._scheduleOcrProgressRefresh();
          }
        },
      })
      .then((result) => {
        if (envelopes["ocr"]) {
          envelopes["ocr"].activity_state = "idle";
          envelopes["ocr"].activity_label = null;
          envelopes["ocr"].activity_progress = null;
        }
        if (result.ok) {
          pfNotify(this, completeNotice[mode] || "OCR completed");
        } else if (result.cancelled || sawCancelled) {
          pfNotify(this, t("ocr_stopped_notice"));
        } else {
          // #126: surface the real reason instead of a generic failure —
          // failed keys, then the registry's availability_reason, then the
          // exit code.
          const failed = failedKeys.filter(Boolean).join(", ");
          const payload = result.payload as Record<string, unknown> | null;
          const payloadError = payload?.error as
            | { message?: unknown }
            | undefined;
          const payloadReason =
            typeof payload?.availability_reason === "string"
              ? payload.availability_reason
              : typeof payloadError?.message === "string"
                ? payloadError.message
                : "";
          const base =
            failed || (payloadReason ? formatHumanError(payloadReason) : "");
          const detail =
            skippedCount > 0
              ? `${base ? base + " " : ""}(${skippedCount} skipped)`
              : base || "操作未完成，请重试或复制诊断信息";
          pfNotify(this, t("ocr_failed_notice") + ": " + detail, 8000);
        }
        this._refreshAllReadModels();
        this.display();
      })
      .catch((err: Error) => {
        if (envelopes["ocr"]) {
          envelopes["ocr"].activity_state = "idle";
          envelopes["ocr"].activity_label = null;
          envelopes["ocr"].activity_progress = null;
        }
        pfNotify(
          this,
          t("ocr_failed_notice") +
            ": " +
            formatHumanError(err, "ocr_error_notice"),
          8000
        );
        this._refreshAllReadModels();
        this.display();
      });
  }
  /** Dispatch memory build: distinct build vs embed modes, overlay activity, terminal re-probe (Issue #78). */
  /** RC UX Seam: `embedMode` distinguishes a full rebuild (--force) from a
   * resume (--resume).  The backend action (embed.build vs embed.resume)
   * decides which flag; the frontend never guesses. */
  _dispatchMemoryBuild(
    kind: "build" | "embed",
    embedMode?: "force" | "resume",
    actionIdOverride?: string
  ): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    const client = this.getClient();
    if (!client) {
      pfNotify(this, t("runtime_not_available") || "Environment unavailable");
      return;
    }
    if (
      typeof client?.isOperationActive === "function" &&
      client.isOperationActive()
    ) {
      pfNotify(this, t("embed_already_running") || "Operation already running");
      return;
    }

    const envelopes = this._capabilityState ?? {};
    const primaryActionId = envelopes["memory"]?.action?.primary?.action_id;
    let actionId: string;
    if (actionIdOverride) {
      actionId = actionIdOverride;
    } else if (kind === "embed") {
      if (embedMode === "resume") {
        actionId = "embed.resume";
      } else if (embedMode === "force") {
        actionId = "embed.build";
      } else if (
        primaryActionId === "embed.resume" ||
        primaryActionId === "embed.build"
      ) {
        actionId = primaryActionId;
      } else {
        actionId = "embed.build";
      }
    } else {
      if (
        primaryActionId === "memory.build" ||
        primaryActionId === "memory.rebuild"
      ) {
        actionId = primaryActionId;
      } else {
        actionId = "memory.rebuild";
      }
    }

    const ALLOWED_ACTIONS: Record<"embed" | "build", ReadonlySet<string>> = {
      embed: new Set(["embed.build", "embed.resume"]),
      build: new Set(["memory.build", "memory.rebuild"]),
    };

    if (!ALLOWED_ACTIONS[kind].has(actionId)) {
      pfNotify(
        this,
        (t("action_unknown_pair") || "Unknown action: {verb}").replace(
          "{verb}",
          actionId
        )
      );
      return;
    }
    if (envelopes["memory"]) {
      envelopes["memory"].activity_state = "running";
      envelopes["memory"].activity_label =
        kind === "embed"
          ? t("embed_activity_building") || "Building vector index…"
          : "Building memory…";
    }
    this.display();

    let sawCancelled = false;
    const runPromise = client.runAction(
      {
        action_id: actionId,
        scope: { kind: "all" },
        confirm: actionId,
      },
      {
        onEvent: (event) => {
          if (event.event === "cancelled") sawCancelled = true;
          if (event.event === "progress") {
            const current = Number(event.current ?? 0);
            const total = Number(event.total ?? 1);
            this.plugin._embedProgress = {
              current,
              total,
              key: String(event.item_id ?? ""),
            };
            if (envelopes["memory"]) {
              envelopes["memory"].activity_progress = { current, total };
            }
            this.refreshTaskProgress();
          }
        },
      }
    );

    void (async () => {
      try {
        const result = await runPromise;
        if (envelopes["memory"]) {
          envelopes["memory"].activity_state = "idle";
          envelopes["memory"].activity_label = null;
          envelopes["memory"].activity_progress = null;
        }

        if (result.ok) {
          pfNotify(
            this,
            kind === "embed"
              ? t("embed_build_complete")
              : t("feat_memory_rebuild_done")
          );
        } else if (result.cancelled || sawCancelled) {
          pfNotify(this, t("embed_build_stopped"), 8000);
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
                : "操作未完成，请重试或复制诊断信息";
          pfNotify(
            this,
            (t("sr_build_failed_notice") || "Build failed: {detail}").replace(
              "{detail}",
              reason
            ),
            8000
          );
        }
      } catch (err: any) {
        if (envelopes["memory"]) {
          envelopes["memory"].activity_state = "idle";
          envelopes["memory"].activity_label = null;
          envelopes["memory"].activity_progress = null;
        }
        pfNotify(
          this,
          (t("sr_build_failed_notice") || "Build failed: {detail}").replace(
            "{detail}",
            err?.message ?? String(err)
          ),
          8000
        );
      } finally {
        this._refreshAllReadModels();
        this.display();
      }
    })();
  }
  /** Shared module detail shell for all five operational modules. */
  _renderModuleDetailShell(
    containerEl: HTMLElement,
    mod: CapabilityModule | "agent",
    showPrimary = true
  ): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    containerEl.classList.add("pf-module-detail");

    const topNav = containerEl.createDiv({ cls: "pf-module-detail-nav" });
    const detailModules = this._getOverviewModules();
    const selector = topNav.createDiv({
      cls: "pf-module-detail-selector",
      attr: { role: "tablist", "aria-label": t("md_module_switcher") },
    });
    for (const dm of detailModules) {
      const btn = selector.createEl("button", {
        cls:
          "pf-module-detail-btn" +
          (dm.id === mod ? " pf-module-detail-btn--active" : ""),
        text: dm.label,
        attr: {
          role: "tab",
          "aria-selected": String(dm.id === mod),
        },
      });
      btn.addEventListener("click", () => {
        this._selectedDetailModule = dm.id;
        this._focusTargetId = "#pf-" + dm.id + "-detail-heading";
        this.display();
      });
    }

    // #15: a deep detail states where you are — Control center › Modules ›
    // <this module> — and the back button above is the way back.
    topNav.createEl("span", {
      cls: "caption",
      text:
        (t("nav_home") || "Control center") +
        " › " +
        (t("tab_modules") || "Modules") +
        " › " +
        this._getUserModuleName(mod),
      attr: { "data-pf-testid": "module-detail-breadcrumb" },
    });

    const nativeSelect = containerEl.createEl("select", {
      cls: "pf-module-switcher",
      attr: { "aria-label": t("md_module_switcher") },
    });
    for (const dm of detailModules) {
      const option = nativeSelect.createEl("option", {
        text: dm.label,
        attr: { value: dm.id },
      }) as HTMLOptionElement;
      option.selected = dm.id === mod;
    }
    nativeSelect.addEventListener("change", () => {
      this._selectedDetailModule = nativeSelect.value;
      this._focusTargetId = "#pf-" + nativeSelect.value + "-detail-heading";
      this.display();
    });

    const env =
      mod === "agent"
        ? this._getAgentPlaceholderEnvelope()
        : (this._capabilityState?.[mod] ?? createUnknownEnvelope(mod));
    const userState =
      env.user_state ??
      (env.capability_state === "ready" ? "ready" : "action_required");
    const summary = containerEl.createDiv({
      cls: "pf-module-summary",
      attr: { "aria-live": "polite" },
    });
    const header = summary.createDiv({ cls: "pf-module-summary-header" });
    header.createDiv({
      cls: "pf-module-summary-name pf-module-detail-heading",
      text: this._getUserModuleName(mod),
      attr: {
        id: "pf-" + mod + "-detail-heading",
        tabindex: "-1",
        role: "heading",
        "aria-level": "2",
      },
    });
    if (mod === "agent") {
      const presence = this._getEffectiveAgentPresence();
      this._renderAgentPresenceBadge(header, presence, true);
      summary.createEl("p", {
        cls: "pf-module-summary-consequence",
        text: this._getAgentPresenceSentence(presence),
      });
    } else {
      renderStatusBadge(header, userState, this._getUserStateLabel(userState));
      summary.createEl("p", {
        cls: "pf-module-summary-consequence",
        text: this._getModuleConsequence(mod, env),
      });
    }

    if (env.activity_state === "running") {
      renderActivityRow(summary, {
        label: t("cc_activity_running"),
        progress: env.activity_progress,
      });
    }
    const primary = env.action?.primary;

    if (showPrimary && primary && userState !== "ready" && mod !== "agent") {
      const actionKey =
        "action_" + (primary.action_id ?? primary.verb).replace(/[.-]/g, "_");
      const translated = t(actionKey);
      const label =
        translated !== actionKey
          ? translated
          : t("cc_action_" + primary.verb) !== "cc_action_" + primary.verb
            ? t("cc_action_" + primary.verb)
            : t("cc_action_probe");
      renderActionButton(summary, {
        label,
        loading: env.activity_state === "running",
        onClick: () => this._dispatchModuleAction(mod, env),
      });
    }

    const details = summary.createEl("details", {
      cls: "pf-module-diagnostics",
    });
    details.createEl("summary", { text: t("advanced_diagnostics") });
    const diagnostics = details.createDiv({
      cls: "pf-module-diagnostics-body",
    });
    diagnostics.createEl("div", {
      text: t("cc_diag_module") + ": " + env.module,
    });
    diagnostics.createEl("div", {
      text: t("cc_diag_state") + ": " + this._getUserStateLabel(userState),
    });
    diagnostics.createEl("div", {
      text: t("cc_diag_severity") + ": " + env.severity,
    });
    diagnostics.createEl("div", {
      text: t("cc_diag_activity") + ": " + env.activity_state,
    });
    diagnostics.createEl("div", {
      text: t("cc_diag_reason") + ": " + env.reason.code,
    });
    diagnostics.createEl("div", {
      text: t("cc_diag_ttl") + ": " + env.ttl_seconds + "s",
    });
    for (const notice of env.notices ?? []) {
      diagnostics.createEl("div", { text: notice.message });
    }
    diagnostics.createEl("div", {
      text:
        t("cc_diag_updated") + ": " + new Date(env.updated_at).toLocaleString(),
    });
  }

  /** Render the Help tab — fetches Markdown from GitHub for live-editable docs. */
  _renderHelpTab(
    containerEl: HTMLElement,
    opts?: { embedded?: boolean }
  ): void {
    const embedded = opts?.embedded === true;
    if (this.plugin?.settings?.language) {
      setLanguage(this.app, this.plugin.settings.language);
    }
    if (!embedded) {
      containerEl.createEl("div", {
        cls: "pf-cc-eyebrow",
        text: t("help_section_label"),
      });
      new Setting(containerEl)
        .setName(t("help_title") || "Help")
        .setHeading()
        .setClass("pf-cc-title");
      containerEl.createEl("p", {
        cls: "pf-cc-lede",
        text:
          t("help_lede") ||
          "Open the relevant module, or copy a diagnostic for support.",
      });
    }

    const helpEnvelope = this._capabilityState?.help;
    const helpAction = helpEnvelope?.action?.primary;
    if (
      helpEnvelope &&
      helpAction?.action_id === "help.restore" &&
      helpAction.availability === "available"
    ) {
      const actionKey = "action_" + helpAction.action_id.replace(/[.-]/g, "_");
      const translated = t(actionKey);
      const restore = containerEl.createDiv({ cls: "pf-help-restore" });
      restore.createEl("p", {
        text: t("help_restore_missing"),
      });
      renderActionButton(restore, {
        label: translated !== actionKey ? translated : helpAction.label,
        onClick: () => this._dispatchModuleAction("help", helpEnvelope),
      });
    }
    const isZhHelp = getActiveLang(this.app) === "zh";

    // Support & Diagnostics section is rendered FIRST locally BEFORE remote doc fetch
    // so users offline or behind firewalls immediately see Support & Guide (PF-UI-004).
    const supportCard = embedded
      ? containerEl.createDiv({
          cls: "pf-help-section pf-help-support-card is-embedded",
          attr: { "data-pf-testid": "help-support-section" },
        })
      : containerEl.createEl("details", {
          cls: "pf-help-section pf-help-support-card",
          attr: { open: "true", "data-pf-testid": "help-support-section" },
        });
    supportCard.createEl(embedded ? "div" : "summary", {
      cls: "pf-help-section-title",
      text: t("help_support") || "Support & Diagnostics",
    });
    const supportBody = supportCard.createDiv({ cls: "pf-help-section-body" });
    supportBody.createEl("p", {
      cls: "setting-item-description",
      text:
        t("help_support_desc") ||
        "Copies module state and versions only; excludes keys, notes, and paths.",
    });
    const supportActions = supportBody.createDiv({
      cls: "pf-help-support-actions",
    });
    supportActions
      .createEl("button", {
        cls: "pf-btn pf-btn-primary pf-help-diagnostic-btn",
        text: t("help_copy") || "Copy Support Diagnostic",
        attr: { type: "button", "data-pf-testid": "help-copy-diagnostic" },
      })
      .addEventListener("click", () =>
        this._buildAndCopyDiagnostic(supportBody)
      );
    const manualBtn = supportActions.createEl("a", {
      cls: "pf-btn pf-btn-secondary pf-help-manual-link",
      text:
        t("settings_manual_link") ||
        t("help_open_documentation") ||
        "Open Documentation",
      href: "https://github.com/LLLin000/PaperForge/blob/master/docs/user-manual.md",
    });
    manualBtn.setAttr("target", "_blank");
    manualBtn.setAttr("rel", "noopener noreferrer");

    // Loading indicator for live online docs
    const loading = containerEl.createEl("p", {
      cls: "pf-help-loading",
      text: isZhHelp ? "正在加载在线帮助文档…" : "Loading help content\u2026",
    });

    const lang = getActiveLang(this.app);
    const base =
      "https://api.github.com/repos/LLLin000/PaperForge/contents/docs/help";
    const files = ["guide", "faq", "support"];
    const self = this;
    const docsHost = containerEl.createDiv({ cls: "pf-help-docs-host" });

    // Developer UI Gallery tucked into a subtle collapsed footer at the bottom of Help
    if (process.env.PF_INCLUDE_GALLERY !== "0") {
      const devDetails = containerEl.createEl("details", {
        cls: "pf-help-section pf-help-dev-details pf-help-dev-footer",
        attr: { "data-pf-testid": "help-developer-tools" },
      });
      devDetails.createEl("summary", {
        cls: "pf-help-section-title",
        text: isZhHelp
          ? "开发者工具（UI 组件画廊）"
          : "Developer Tools (UI Component Gallery)",
      });
      const devBody = devDetails.createDiv({ cls: "pf-help-section-body" });
      const devRow = devBody.createDiv({ cls: "pf-cc-theme-bar" });
      const devCopy = devRow.createDiv({ cls: "pf-cc-theme-copy" });
      devCopy.createEl("div", {
        cls: "pf-cc-theme-label",
        text: t("settings_gallery_label"),
      });
      devCopy.createEl("div", {
        cls: "pf-cc-theme-desc",
        text: t("settings_gallery_desc"),
      });
      const galleryBtn = devRow.createEl("button", {
        cls: "pf-btn pf-btn-secondary",
        text: t("settings_gallery_btn"),
        attr: { type: "button", "data-pf-testid": "settings-open-gallery" },
      });
      galleryBtn.addEventListener("click", () => {
        void (
          this.plugin as unknown as { openUiGallery?: () => Promise<void> }
        ).openUiGallery?.();
      });
    }

    const fetchHelpDoc = async (url: string): Promise<{ content: string }> => {
      if (typeof requestUrl === "function") {
        const res = await requestUrl({ url });
        if (!res || (typeof res.status === "number" && res.status >= 400)) {
          throw new Error(`HTTP ${res?.status ?? "error"}`);
        }
        if (
          res.json &&
          typeof (res.json as { content?: unknown }).content === "string"
        ) {
          return res.json as { content: string };
        }
        if (typeof res.text === "string" && res.text.trim()) {
          return JSON.parse(res.text) as { content: string };
        }
        throw new Error("Empty help response");
      }
      if (typeof fetch === "function") {
        const r = await fetch(url);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return (await r.json()) as { content: string };
      }
      throw new Error("No HTTP client available");
    };

    // One <details> per file up front: each section loads (and can fail)
    // independently, so a partial outage keeps the healthy sections and
    // offers a retry for the failed one instead of silently dropping it.
    const loadingText =
      getActiveLang(this.app) === "zh" ? "正在加载…" : "Loading\u2026";
    const fallbackTitle = (name: string): string => {
      const key = `help_section_${name}`;
      const translated = t(key);
      return translated !== key ? translated : name;
    };
    const docUi = new Map<
      string,
      { section: HTMLElement; summary: HTMLElement; body: HTMLElement }
    >();
    for (const f of files) {
      const section = docsHost.createEl("details", {
        cls: "pf-help-section",
        attr: {
          "data-pf-testid": `help-doc-${f}`,
          "data-load-state": "loading",
        },
      });
      const summary = section.createEl("summary", {
        cls: "pf-help-section-title",
        text: fallbackTitle(f),
      });
      const bodyEl = section.createDiv({ cls: "pf-help-section-body" });
      bodyEl.createEl("p", {
        cls: "pf-help-loading-inline",
        text: loadingText,
      });
      docUi.set(f, { section, summary, body: bodyEl });
    }

    const loadDocSection = async (name: string): Promise<boolean> => {
      const ui = docUi.get(name);
      if (!ui || !docsHost.isConnected) return false;
      ui.section.setAttribute("data-load-state", "loading");
      ui.body.empty();
      ui.body.createEl("p", {
        cls: "pf-help-loading-inline",
        text: loadingText,
      });
      try {
        const j = await fetchHelpDoc(`${base}/${lang}/${name}.md`);
        const bin = atob(j.content.replace(/\n/g, ""));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const text = new TextDecoder().decode(bytes);
        if (!text.trim()) throw new Error("Empty help doc");
        if (!docsHost.isConnected) return false;
        const titleMatch = text.match(/^#\s+(.+)/m);
        if (titleMatch) ui.summary.textContent = titleMatch[1];
        const bodyText = text.replace(/^#\s+.+(\r?\n|$)/, "").trim();
        ui.body.empty();
        await MarkdownRenderer.render(
          self.app,
          bodyText,
          ui.body,
          "",
          self.plugin as unknown as Component
        );
        ui.section.setAttribute("data-load-state", "ok");
        docsHost.querySelector(".pf-help-load-error")?.remove();
        return true;
      } catch {
        if (!docsHost.isConnected) return false;
        ui.section.setAttribute("data-load-state", "error");
        ui.body.empty();
        const errBox = ui.body.createDiv({
          cls: "pf-help-section-error",
          attr: {
            role: "alert",
            "data-pf-testid": `help-doc-${name}-error`,
          },
        });
        errBox.createEl("p", {
          cls: "pf-help-error-title",
          text:
            t("help_section_load_failed") ||
            "This section could not be loaded.",
        });
        const retryBtn = errBox.createEl("button", {
          cls: "pf-btn pf-btn-secondary pf-help-retry-btn",
          text: t("retry"),
          attr: {
            type: "button",
            "aria-label": t("help_retry_section"),
            "data-pf-testid": `help-doc-${name}-retry`,
          },
        });
        retryBtn.addEventListener("click", () => {
          void loadDocSection(name);
        });
        return false;
      }
    };

    void Promise.allSettled(files.map((f) => loadDocSection(f))).then(
      (results) => {
        if (loading.parentElement !== containerEl) return;
        loading.remove();
        const anyOk = results.some(
          (r) => r.status === "fulfilled" && r.value === true
        );
        if (!anyOk && !docsHost.querySelector('[data-load-state="ok"]')) {
          const errBox = docsHost.createDiv({
            cls: "pf-help-load-error",
            attr: { "data-pf-testid": "help-offline-fallback" },
          });
          errBox.createEl("p", {
            cls: "pf-help-error-title",
            text: isZhHelp
              ? "离线快速上手指南（在线文档暂不可达）"
              : "Offline Quick-Start Guide (online docs unavailable)",
          });
          const ul = errBox.createEl("ul", { cls: "setting-item-description" });
          const tips = isZhHelp
            ? [
                "同步文献：在控制中心点击「同步 Zotero」，直接以只读方式读取本地 Zotero 数据库，无需安装 Better BibTeX。",
                "阅读与批注：点击文献表中的论文标题即可打开内置 PDF 阅读器与右侧伴读栏，高亮与笔记实时保存在当前库中。",
                "按需解析与检索：在「模块 → 文献解析 (OCR)」粘贴密钥即可提取图表；在「语义检索」可零费用开启本地离线模型。",
                "排查问题：点击上方「复制支持诊断信息」可安全导出不含隐私与密钥的排障报告。",
              ]
            : [
                "Sync Library: Click 'Sync Zotero' in Control Center to read your local Zotero database directly (read-only, no Better BibTeX required).",
                "Read & Annotate: Click any paper in the Library Table to open the built-in PDF reader and companion sidebar.",
                "Optional OCR & Search: Paste a PaddleOCR key under Modules → OCR for structured figures/tables, or enable free offline semantic search under Smart Retrieval.",
                "Troubleshooting: Click 'Copy Support Diagnostic' above to export a privacy-redacted diagnostic report.",
              ];
          for (const tip of tips) {
            ul.createEl("li", { text: tip });
          }
        }
      }
    );
  }

  _runManualSync() {
    if (this._libraryRunning || this.plugin._autoSyncRunning) {
      pfNotify(this, t("settings_sync_already_running"), 4000);
      this.display();
      return;
    }
    if (this._libraryConfigDraftDirty) {
      const isZhDraft = getActiveLang(this.app) === "zh";
      pfNotify(
        this,
        isZhDraft
          ? "文件夹选择已修改但尚未应用，后台仍是上次保存的范围。请点击「保存并同步」应用这次选择后再同步。"
          : 'Your folder selection changed but is not applied yet; the saved scope is still in effect. Use "Save & Sync" to apply this selection first.',
        8000
      );
      this.display();
      return;
    }
    const vp =
      (this.app.vault.adapter as unknown as { basePath?: string }).basePath ??
      "";
    const client = this.getClient();
    if (!client) {
      pfNotify(this, t("runtime_not_available") || "Environment unavailable");
      return;
    }

    // Overlay envelope activity
    const envelopes = this._capabilityState ?? {};
    if (envelopes["library"]) {
      envelopes["library"].activity_state = "running";
      envelopes["library"].activity_label = "Syncing library…";
    }

    const pluginCtl = this.plugin as unknown as {
      clearLastAutoSyncError?: () => void;
      setManualSyncActive?: (active: boolean) => void;
      _emitStateChanged?: () => void;
      refreshBaseSnapshot?: () => Promise<unknown>;
      refreshUpgradePlan?: () => Promise<unknown>;
    };
    pluginCtl.clearLastAutoSyncError?.();
    if (typeof pluginCtl.setManualSyncActive === "function") {
      pluginCtl.setManualSyncActive(true);
    } else {
      this.plugin._autoSyncRunning = true;
      pluginCtl._emitStateChanged?.();
    }
    this._libraryRunning = true;
    this.display();

    void (async () => {
      let exitCode = 1;
      try {
        if (typeof client.configList === "function") {
          const isZhSync = getActiveLang(this.app) === "zh";
          const blockSync = (zh: string, en: string): boolean => {
            pfNotify(this, zh ? (isZhSync ? zh : en) : en, 8000);
            return true;
          };
          let fields: { key: string; value: string | boolean }[] = [];
          try {
            fields = (await client.configList()).fields ?? [];
          } catch (e) {
            if (
              blockSync(
                "无法核对已保存的 Zotero 范围，同步已阻止。请先点「保存并同步」。",
                "Could not verify the saved Zotero scope, so sync was blocked. Use Save & Sync first."
              )
            )
              return;
          }
          const pickField = (k: string) => fields.find((f) => f.key === k);
          const mirrorSettings = this.plugin.settings;
          const backendSource = String(
            pickField("zotero_source_mode")?.value ?? ""
          ).trim();
          const mirrorSource = String(
            mirrorSettings.zotero_source_mode ?? ""
          ).trim();
          if (backendSource && mirrorSource && backendSource !== mirrorSource) {
            if (
              blockSync(
                "已保存的 Zotero 来源与当前选择不一致，同步已阻止。请点「保存并同步」应用当前选择。",
                "The saved Zotero source differs from the current selection, so sync was blocked. Use Save & Sync to apply it."
              )
            )
              return;
          }
          const effectiveSource = backendSource || mirrorSource;
          if (effectiveSource !== "bbt") {
            const backendScope = parseZoteroScopeStoredValue(
              pickField("zotero_selected_collections")?.value
            );
            if (backendScope === null) {
              blockSync(
                "已保存的 Zotero 文件夹范围损坏，同步已阻止。请重新勾选并点「保存并同步」。",
                "The saved Zotero folder scope is malformed, so sync was blocked. Re-select folders and use Save & Sync."
              );
              return;
            }
            if (backendScope.length === 0) {
              if (
                blockSync(
                  "尚未保存 Zotero 文件夹范围，同步已阻止。请勾选文件夹（或导入整个文库）并点「保存并同步」。",
                  "No Zotero folder scope is saved yet, so sync was blocked. Select folders (or the whole library) and use Save & Sync."
                )
              )
                return;
            }
            const mirrorScope = normalizeZoteroScopeSelection(
              mirrorSettings.zotero_selected_collections
            );
            if (
              mirrorScope.length > 0 &&
              !zoteroScopeSelectionsEqual(mirrorScope, backendScope)
            ) {
              if (
                blockSync(
                  "当前文件夹选择与已保存范围不一致，同步已阻止。请点「保存并同步」应用这次选择。",
                  "The current folder selection differs from the saved scope, so sync was blocked. Use Save & Sync to apply this selection."
                )
              )
                return;
            }
            const mirrorDomain = String(
              mirrorSettings.domain_mode ?? ""
            ).trim();
            const backendDomain = String(
              pickField("domain_mode")?.value ?? ""
            ).trim();
            if (
              mirrorDomain &&
              backendDomain &&
              mirrorDomain !== backendDomain
            ) {
              if (
                blockSync(
                  "已保存的目录组织方式与当前选择不一致，同步已阻止。请先点「保存并同步」。",
                  "The saved folder layout differs from the current selection, so sync was blocked. Use Save & Sync first."
                )
              )
                return;
            }
            const normDir = (v: unknown) =>
              String(v ?? "")
                .trim()
                .replace(/\\/g, "/")
                .replace(/\/+$/, "");
            const mirrorDir = normDir(mirrorSettings.zotero_data_dir);
            const backendDir = normDir(pickField("zotero_data_dir")?.value);
            if (mirrorDir && backendDir && mirrorDir !== backendDir) {
              if (
                blockSync(
                  "已保存的 Zotero 目录与当前选择不一致，同步已阻止。请先点「保存并同步」。",
                  "The saved Zotero directory differs from the current selection, so sync was blocked. Use Save & Sync first."
                )
              )
                return;
            }
          }
        }
        const result = await client.sync();
        exitCode = result?.ok === false ? 1 : 0;
        if (exitCode === 0) {
          this._lastSyncTime = new Date().toLocaleTimeString();
          this.plugin._lastSyncTime = this._lastSyncTime;
          pluginCtl.clearLastAutoSyncError?.();
          void pluginCtl.refreshBaseSnapshot?.().catch(() => undefined);
          pfNotify(this, t("settings_sync_complete"), 4000);
          // #127: consume backend next_actions. Automatic local work starts
          // now; consent-required work remains visible in the module card.
          void orchestrateFromSync(JSON.stringify(result), {
            runAction: (req) => client.runAction(req),
            silentPending: true,
          });
        } else {
          const errObj = (
            result as
              | { error?: { code?: string; message?: string } }
              | null
              | undefined
          )?.error;
          const vaultBlock = classifyVaultUpgradeSyncError(
            errObj?.code,
            errObj?.message
          );
          if (vaultBlock) {
            pluginCtl.clearLastAutoSyncError?.();
            void pluginCtl
              .refreshUpgradePlan?.()
              .then(() => this.display())
              .catch(() => undefined);
            pfNotify(
              this,
              t(
                vaultBlock === "upgrade_required"
                  ? "settings_sync_upgrade_required"
                  : "settings_sync_healing_pending"
              ),
              8000
            );
          } else {
            pfNotify(
              this,
              t("settings_sync_failed").replace(
                "{detail}",
                formatHumanError(errObj?.message || "sync_failed")
              ),
              8000
            );
          }
        }
      } catch (err: unknown) {
        const rawMsg = err instanceof Error ? err.message : String(err ?? "");
        const vaultBlock = classifyVaultUpgradeSyncError(null, rawMsg);
        if (vaultBlock) {
          pluginCtl.clearLastAutoSyncError?.();
          void pluginCtl
            .refreshUpgradePlan?.()
            .then(() => this.display())
            .catch(() => undefined);
          pfNotify(
            this,
            t(
              vaultBlock === "upgrade_required"
                ? "settings_sync_upgrade_required"
                : "settings_sync_healing_pending"
            ),
            8000
          );
        } else {
          pfNotify(
            this,
            t("settings_sync_failed").replace(
              "{detail}",
              formatHumanError(err)
            ),
            8000
          );
        }
      } finally {
        if (typeof pluginCtl.setManualSyncActive === "function") {
          pluginCtl.setManualSyncActive(false);
        } else {
          this.plugin._autoSyncRunning = false;
          pluginCtl._emitStateChanged?.();
        }
        this._libraryRunning = false;
        this._memoryStatusText = null;
        if (envelopes["library"]) {
          envelopes["library"].activity_state = "idle";
          envelopes["library"].activity_label = null;
        }
        // #161: completed mutation → invalidate all + probe all; the
        // library exit code is forwarded for sync-failure detection (#78).
        this._refreshAllReadModels(exitCode);
        this._refreshSnapshots(vp);
      }
    })();
  }

  _refreshSnapshots(_vp: string) {
    // #161/R: snapshot readers are retired; status text comes from probe
    // envelopes. `runtime-health` remains an on-demand diagnostic warm-up,
    // dispatched through the shared client — the transport owns the
    // runtime resolution and sanitized env.
    this._refreshPending = true;
    void this.getClient()
      .runtimeHealth()
      .catch(() => undefined)
      .finally(() => {
        this._refreshPending = false;
        const memEnv = this._capabilityState?.["memory"];
        const embedEnv = this._capabilityState?.["embed"];
        this._memoryStatusText = memEnv
          ? ((memEnv as { reason?: { text?: string } }).reason?.text ?? null)
          : null;
        this._embedStatusText = embedEnv
          ? ((embedEnv as { reason?: { text?: string } }).reason?.text ?? null)
          : null;
        this.display();
      });
  }

  _debouncedSave() {
    clearTimeout(this._saveTimeout!);
    this._saveTimeout = setTimeout(() => {
      void this.plugin.saveSettings();
    }, 500);
  }

  // ── Capability state management (Issue #76) ──

  /**
   * Ensure capabilityState exists for all six modules.
   * Always materializes unknown envelopes when stored map is absent/partial,
   * so first-run immediately probes Installation+Help.
   */
  _initCapabilityState(): void {
    // A redraw between the versioned probe and probeAll must not replace
    // their in-memory results with the previous persisted snapshot.
    if (this._silentRevalidating && this._capabilityState) return;
    const appAny = this.app as unknown as {
      loadLocalStorage?: (k: string) => unknown;
    };
    let localStored: unknown = null;
    if (typeof appAny?.loadLocalStorage === "function") {
      try {
        localStored = appAny.loadLocalStorage("paperforge:capability-state");
      } catch {
        localStored = null;
      }
    }
    const stored = (
      localStored && typeof localStored === "object"
        ? localStored
        : (this.plugin.settings.capabilityState ?? {})
    ) as Record<string, unknown>;
    const validated = validatePersistedEnvelopes(
      stored,
      CAPABILITY_MODULES as unknown as string[]
    );
    // Keep last valid state visible across TTL expiration (Stale-While-Revalidate)
    // and silently verify in background rather than flashing "Checking..." on every open.
    for (const mod of CAPABILITY_MODULES) {
      const raw = stored[mod];
      if (
        raw &&
        typeof raw === "object" &&
        isValidEnvelope(raw, mod) &&
        isEnvelopeStale(raw as ProbeEnvelope) &&
        (raw as ProbeEnvelope).user_state !== "checking"
      ) {
        validated[mod] = raw as ProbeEnvelope;
        this._staleModulesNeedingSilentRefresh.add(mod);
      }
    }
    this._capabilityState = validated;
    this._persistCapabilityState();
  }

  /** Persist capability state via Obsidian app storage when available, else plugin settings (skips write when unchanged). */
  _persistCapabilityState(): void {
    if (!this._capabilityState) return;
    const serialized = JSON.stringify(this._capabilityState);
    if (serialized === this._lastPersistedCapJson) return;
    this._lastPersistedCapJson = serialized;
    const appAny = this.app as unknown as {
      saveLocalStorage?: (k: string, v: unknown) => void;
    };
    if (typeof appAny?.saveLocalStorage === "function") {
      try {
        appAny.saveLocalStorage(
          "paperforge:capability-state",
          this._capabilityState
        );
        return;
      } catch {
        // Fall through to settings fallback
      }
    }
    this.plugin.settings.capabilityState = this._capabilityState;
    this.plugin.saveSettings();
  }

  /** Call `paperforge probe <module> --json` and store the validated envelope unchanged. */
  _probeModule(
    mod: CapabilityModule,
    lastOperationExitCode?: number,
    opts?: { silent?: boolean }
  ): void {
    if (this._probing.has(mod)) return;
    this._probing.add(mod);

    if (!opts?.silent) {
      // Show probing state immediately for explicit user-triggered / first-run checks
      const current = this._capabilityState?.[mod];
      const probing: ProbeEnvelope = {
        schema_version: 2,
        module: mod,
        capability_state: current?.capability_state ?? "unknown",
        activity_state: "running",
        activity_label: "Probing...",
        activity_progress: null,
        severity: "unknown",
        reason: { code: `${mod}.probing`, text: `Checking ${mod} status...` },
        action: { primary: probeAction(mod) },
        notices: current?.notices ?? [],
        user_state: "checking",
        capability_kind:
          mod === "installation" || mod === "library" ? "required" : "optional",
        maintenance_eligible: false,
        user_visible_failure: false,
        user_impact: null,
        updated_at: new Date().toISOString(),
        ttl_seconds: current?.ttl_seconds ?? 0,
      };
      this._updateCapabilityEnvelope(mod, probing);
    }

    if (!this._isNativeEngineReady()) {
      this._probing.delete(mod);
      if (mod === "installation") {
        this._updateCapabilityEnvelope(mod, this._setupRequiredEnvelope());
      } else if (mod === "help") {
        // Help/docs do not need the runtime; keep the honest invalid state.
        this._updateCapabilityEnvelope(mod, createInvalidEnvelope(mod));
      } else {
        this._updateCapabilityEnvelope(
          mod,
          this._blockedByRuntimeEnvelope(mod)
        );
      }
      return;
    }

    const client = this.getClient();
    const minEngine = this._minEngineVersion();
    client
      .probe(mod, {
        expectedVersion:
          mod === "installation" ? this.plugin.manifest?.version : undefined,
        ...(mod === "installation" && minEngine
          ? { minEngineVersion: minEngine }
          : {}),
        lastOperationExitCode:
          mod === "library" &&
          lastOperationExitCode != null &&
          lastOperationExitCode !== 0
            ? lastOperationExitCode
            : undefined,
      })
      .then((envelope) => {
        this._probing.delete(mod);
        if (isValidEnvelope(envelope, mod)) {
          this._realProbedModules.add(mod);
          this._updateCapabilityEnvelope(mod, envelope);
        } else {
          // Ownership: probe bypasses the typed PFResult choke point (raw
          // envelope read), so this local validation owns the terminal.
          // Never dump the envelope — fixed metadata only.
          traceConsoleError({
            op: `probe.${mod}`,
            stage: "protocol",
            code: "protocol_error",
            exitCode: 0,
          });
          this._updateCapabilityEnvelope(mod, createInvalidEnvelope(mod));
        }
      })
      .catch((err: Error) => {
        this._probing.delete(mod);
        if (
          mod === "installation" &&
          (err.message?.includes("runtime not ready") ||
            err.message?.includes("no managed runtime pointer") ||
            err.message?.includes("not ready"))
        ) {
          this._updateCapabilityEnvelope(mod, this._setupRequiredEnvelope());
        } else {
          this._updateCapabilityEnvelope(mod, createInvalidEnvelope(mod));
        }
      });
  }

  /** Wait for a FRESH library probe to reach a terminal envelope after sync.
   * Any probe still in flight from before the sync is allowed to settle and
   * discarded by re-probing, so readiness is never decided from a pre-sync
   * envelope. Awaits direct client.probe("library") so concurrent kernel.state
   * synthetic envelopes cannot race with verification. Returns the terminal
   * envelope, or null on timeout. */
  private async _waitForVerifiedLibraryProbe(
    timeoutMs = 30000
  ): Promise<ProbeEnvelope | null> {
    const deadline = Date.now() + timeoutMs;
    const sleep = (ms: number) =>
      new Promise((resolve) => setTimeout(resolve, ms));
    while (this._probing.has("library") && deadline > Date.now()) {
      await sleep(100);
    }
    this._attemptedProbes.add("library");

    const client = this._tryGetClient();
    if (
      client &&
      typeof client.probe === "function" &&
      this._isNativeEngineReady()
    ) {
      const remaining = Math.max(100, deadline - Date.now());
      this._probing.add("library");
      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeoutSentinel = Symbol("library_probe_timeout");
      try {
        const result = await Promise.race([
          client.probe("library"),
          new Promise<typeof timeoutSentinel>((resolve) => {
            timer = setTimeout(() => resolve(timeoutSentinel), remaining);
          }),
        ]);
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        this._probing.delete("library");
        if (result === timeoutSentinel) {
          return null;
        }
        if (isValidEnvelope(result, "library")) {
          this._realProbedModules.add("library");
          this._updateCapabilityEnvelope("library", result);
          return result;
        }
        const invalid = createInvalidEnvelope("library");
        this._updateCapabilityEnvelope("library", invalid);
        return invalid;
      } catch {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        this._probing.delete("library");
        const invalid = createInvalidEnvelope("library");
        this._updateCapabilityEnvelope("library", invalid);
        return invalid;
      }
    }

    this._probeModule("library");
    while (deadline > Date.now()) {
      const env = this._capabilityState?.library;
      if (
        env &&
        !this._probing.has("library") &&
        env.user_state !== "checking"
      ) {
        return env;
      }
      await sleep(100);
    }
    return null;
  }

  private _blockedByRuntimeEnvelope(mod: CapabilityModule): ProbeEnvelope {
    return {
      schema_version: 2,
      module: mod,
      capability_state: "unknown",
      activity_state: "idle",
      activity_label: null,
      activity_progress: null,
      severity: "warning",
      reason: {
        code: "installation.required",
        text: t("module_blocked_by_runtime"),
      },
      action: { primary: runtimeInstallAction(t("runtime_install_btn")) },
      notices: [],
      user_state: "setup_required",
      capability_kind: mod === "library" ? "required" : "optional",
      maintenance_eligible: false,
      user_visible_failure: false,
      user_impact: null,
      updated_at: new Date().toISOString(),
      ttl_seconds: 60,
    };
  }

  private _isNativeEngineReady(): boolean {
    if (
      this._kernelStateCache?.engine_capabilities?.daemon?.available === true
    ) {
      return true;
    }
    try {
      const cli = this.getClient?.() as
        | { hasDaemonRpc?: () => boolean }
        | null
        | undefined;
      if (cli && typeof cli.hasDaemonRpc === "function") {
        return Boolean(cli.hasDaemonRpc());
      }
      return Boolean(cli);
    } catch {
      return false;
    }
  }

  /** Synthesize honest Overview envelopes from live Rust `kernel.state` in zero-Python mode. */
  private _syncEnvelopesFromKernelState(state: KernelStateDto): boolean {
    const caps = state?.engine_capabilities;
    if (!caps?.daemon?.available) return false;
    const isZh = getActiveLang(this.app) === "zh";
    const ver = caps.daemon.version || this.plugin.manifest?.version || "1.0.0";
    const now = new Date().toISOString();
    const zoteroDir = (this.plugin.settings.zotero_data_dir || "").trim();
    const snapRows = (
      this.plugin as unknown as {
        _baseSnapshotCache?: { rows?: Record<string, unknown> } | null;
      }
    )._baseSnapshotCache?.rows;
    const snapCount = snapRows ? Object.keys(snapRows).length : null;
    const makeEnv = (
      mod: CapabilityModule,
      ready: boolean,
      code: string,
      text: string,
      kind: "required" | "optional",
      details?: Record<string, unknown>
    ): ProbeEnvelope => ({
      schema_version: 2,
      module: mod,
      capability_state: ready
        ? "ready"
        : mod === "library"
          ? "missing_input"
          : "unknown",
      activity_state: "idle",
      activity_label: null,
      activity_progress: null,
      severity: ready ? "ok" : "warning",
      reason: { code, text },
      action: { primary: ready ? null : probeAction(mod) },
      notices: [],
      user_state: ready ? "ready" : "setup_required",
      capability_kind: kind,
      maintenance_eligible: false,
      user_visible_failure: false,
      user_impact: null,
      updated_at: now,
      ttl_seconds: 60,
      ...(details ? { details } : {}),
    });

    const hasPapers = snapCount !== null && snapCount > 0;
    const cfgStatus = String(state?.config_state?.status ?? "").toLowerCase();
    const isNoVault = cfgStatus === "no_vault" || cfgStatus === "uninitialized";
    const libReady =
      !isNoVault &&
      (hasPapers || (Boolean(zoteroDir) && Boolean(caps.zotero?.available)));

    const prevLib = this._capabilityState?.library;
    const prevLibDetails = prevLib?.details as
      | Record<string, unknown>
      | undefined;
    const preserveRealLib = Boolean(
      prevLibDetails &&
      !this._probing.has("library") &&
      prevLib?.updated_at !== new Date(0).toISOString() &&
      (this._realProbedModules.has("library") ||
        Object.keys(prevLibDetails).some((k) => k !== "paper_count"))
    );

    const prevOcr = this._capabilityState?.ocr;
    const prevOcrRealNonReady = Boolean(
      prevOcr &&
      prevOcr.updated_at !== new Date(0).toISOString() &&
      prevOcr.reason?.code !== "ocr.native_ready" &&
      (prevOcr.user_state !== "ready" ||
        prevOcr.capability_state === "missing_input" ||
        prevOcr.reason?.code === "ocr.api_key_missing")
    );
    const ocrProv = String(
      this.plugin.settings.ocr_provider || "paddleocr"
    ).toLowerCase();
    const ocrConfigured =
      (ocrProv === "native_pdf" && Boolean(caps.ocr_rs?.available)) ||
      Boolean(this.plugin.settings._paddleocr_configured);
    const ocrReady = ocrConfigured && !prevOcrRealNonReady;

    const prevMem = this._capabilityState?.memory;
    const prevMemDetails = prevMem?.details as
      | Record<string, unknown>
      | undefined;
    const savedMem = (
      this.plugin.settings?.capabilityState as
        | Record<string, ProbeEnvelope | undefined>
        | undefined
    )?.memory;
    const savedMemDetails = savedMem?.details as
      | Record<string, unknown>
      | undefined;
    const prevMemVec =
      prevMemDetails?.["vector_count"] ??
      prevMemDetails?.["indexed_count"] ??
      savedMemDetails?.["vector_count"] ??
      savedMemDetails?.["indexed_count"];
    const prevMemZero =
      (typeof prevMemVec === "number" && prevMemVec === 0) ||
      prevMem?.reason?.code === "memory.not_built" ||
      prevMem?.reason?.code === "memory.empty";
    const snapRowsForMem = this.plugin.getBaseSnapshotCache?.()?.rows
      ? (Object.values(this.plugin.getBaseSnapshotCache()!.rows) as Array<{
          valid_vector_count?: number;
        }>)
      : null;
    const snapHasVectors = Boolean(
      snapRowsForMem?.some((r) => (r.valid_vector_count ?? 0) > 0)
    );
    const localEmbeddedCount = Number(
      (
        this.plugin as unknown as {
          _lastLocalStatus?: { embedded_papers?: number };
        }
      )?._lastLocalStatus?.embedded_papers ?? 0
    );
    const cachedReadyNoZero = Boolean(
      !prevMemZero &&
      ((prevMem?.capability_state === "ready" &&
        prevMem?.reason?.code !== "memory.native_ready") ||
        savedMem?.capability_state === "ready")
    );
    const prevMemRealNonReady = Boolean(
      prevMem &&
      prevMem.updated_at !== new Date(0).toISOString() &&
      prevMem.reason?.code !== "memory.native_ready" &&
      (prevMem.user_state !== "ready" ||
        prevMem.capability_state === "missing_input" ||
        prevMemZero)
    );
    const isLocalEmbed =
      Boolean(this.plugin.settings.local_embedding_enabled) &&
      ((this.plugin.settings.vector_db_provider_type || "").toLowerCase() ===
        "onnx_local" ||
        !this.plugin.settings.vector_db_provider_type);
    const hasCloudEmbed = Boolean(this.plugin.settings._vector_db_configured);
    const memConfigured =
      (isLocalEmbed && Boolean(caps.embed?.available)) || hasCloudEmbed;
    const memHasVectors =
      (typeof prevMemVec === "number" && prevMemVec > 0) ||
      snapHasVectors ||
      localEmbeddedCount > 0 ||
      cachedReadyNoZero;
    const memReady = memConfigured && !prevMemRealNonReady && memHasVectors;

    const next: Partial<Record<CapabilityModule, ProbeEnvelope>> = {
      installation: makeEnv(
        "installation",
        true,
        "installation.native_rust_ready",
        isZh ? `本地引擎 v${ver} 已就绪` : `Local engine v${ver} ready`,
        "required"
      ),
      ...(!preserveRealLib
        ? {
            library: makeEnv(
              "library",
              libReady,
              libReady ? "library.ready" : "library.zotero_missing",
              libReady
                ? snapCount !== null && snapCount > 0
                  ? isZh
                    ? `已连接 · ${snapCount} 篇文献`
                    : `Connected · ${snapCount} papers`
                  : isZh
                    ? "Zotero 数据目录已就绪"
                    : "Zotero directory ready"
                : isZh
                  ? "请选择 Zotero 数据目录"
                  : "Select Zotero data directory",
              "required",
              snapCount !== null ? { paper_count: snapCount } : undefined
            ),
          }
        : {}),
      ...(!prevOcrRealNonReady
        ? {
            ocr: {
              ...makeEnv(
                "ocr",
                ocrReady,
                ocrReady ? "ocr.native_ready" : "ocr.api_key_missing",
                ocrReady
                  ? isZh
                    ? ocrProv === "native_pdf"
                      ? "本地离线解析已就绪"
                      : "OCR 服务已就绪"
                    : ocrProv === "native_pdf"
                      ? "Local offline OCR ready"
                      : "OCR ready"
                  : isZh
                    ? "待配置（可选）"
                    : "Setup needed (optional)",
                "optional"
              ),
              capability_state: ocrReady ? "ready" : "missing_input",
              user_state: ocrReady ? "ready" : "setup_required",
              severity: ocrReady ? "ok" : "warning",
            },
          }
        : {}),
      ...(!prevMemRealNonReady
        ? {
            memory: {
              ...makeEnv(
                "memory",
                memReady,
                memReady
                  ? "memory.native_ready"
                  : memConfigured
                    ? "memory.not_built"
                    : "memory.not_configured",
                memReady
                  ? isZh
                    ? "语义检索已就绪"
                    : "Semantic search ready"
                  : memConfigured
                    ? isZh
                      ? "待构建"
                      : "Pending build"
                    : isZh
                      ? "未配置（按需）"
                      : "Not configured (optional)",
                "optional"
              ),
              capability_state: memReady ? "ready" : "missing_input",
              user_state: memReady ? "ready" : "not_enabled",
              severity: memReady ? "ok" : "unknown",
            },
          }
        : {}),
    };

    this._capabilityState = this._capabilityState ?? {};
    let changed = false;
    for (const [k, env] of Object.entries(next)) {
      const mod = k as CapabilityModule;
      const prev = this._capabilityState[mod];
      if (!env) continue;
      if (
        prev?.user_state !== env.user_state ||
        prev?.reason?.code !== env.reason.code ||
        prev?.reason?.text !== env.reason.text ||
        Boolean(prev?.action?.primary) !== Boolean(env.action?.primary)
      ) {
        this._capabilityState[mod] = env;
        changed = true;
      }
    }
    if (changed) this._persistCapabilityState();
    return changed;
  }

  /** One installation envelope for "no usable runtime" — the plugin only
   * guides; installing/updating/repairing happens through the external CLI. */
  private _setupRequiredEnvelope(): ProbeEnvelope {
    return {
      schema_version: 2,
      module: "installation",
      capability_state: "unknown",
      activity_state: "idle",
      activity_label: null,
      activity_progress: null,
      severity: "error",
      reason: {
        code: "installation.no_python",
        text: t("runtime_not_ready_reason"),
      },
      action: { primary: runtimeInstallAction(t("runtime_install_btn")) },
      notices: [],
      user_state: "setup_required",
      capability_kind: "required",
      maintenance_eligible: false,
      user_visible_failure: true,
      user_impact: t("runtime_not_ready_impact"),
      updated_at: new Date().toISOString(),
      ttl_seconds: 60,
    };
  }
  /** Update a single module envelope and refresh the display (#85: Last Known State). */
  _updateCapabilityEnvelope(mod: string, envelope: ProbeEnvelope): void {
    if (!this._capabilityState) this._capabilityState = {};
    const prev = this._capabilityState[envelope.module];

    // #85: Capture Last Known State on successful Ready
    if (shouldUpdateLastKnown(prev, envelope)) {
      this._lastKnownState.set(mod, captureLastKnown(envelope));
    }

    this._capabilityState[envelope.module] = envelope;
    this._persistCapabilityState();
    this._scheduleDisplay();
  }

  /** Derive badge i18n key from envelope severity + module. */
  private _ccBadgeKey(env: ProbeEnvelope, mod: CapabilityModule): string {
    if (process.env.PF_INCLUDE_GALLERY === "0") return "";
    if (env.activity_state === "running") return "cc_badge_checking";
    if (env.severity === "ok") return "cc_badge_ok";
    if (env.severity === "error" && mod === "installation")
      return "cc_badge_setup";
    if (env.severity === "warning" || env.severity === "error")
      return "cc_badge_attention";
    return "cc_badge_pending";
  }

  /** CSS severity class from backend severity string. Unknown maps to neutral. */
  _sevClass(severity: string, activity?: string): string {
    if (process.env.PF_INCLUDE_GALLERY === "0") return "";
    if (activity === "running") return "checking";
    if (severity === "error") return "error";
    if (severity === "warning") return "warn";
    if (severity === "unknown") return "unknown";
    return "ok";
  }

  /** Reason code → localized string via i18n key, or null if unmapped.
   *  Tries full dotted code normalized to underscores first (e.g. "installation.ready" → "cc_reason_installation_ready"),
   *  then falls back to bare code (e.g. "ready" → "cc_reason_ready"). */
  /** Localized label for a backend action: the wire label is English. */
  private _actionLabel(primary: ActionPrimary): string {
    if (process.env.PF_INCLUDE_GALLERY === "0") return "";
    const idKey =
      "action_" + (primary.action_id ?? primary.verb).replace(/[.-]/g, "_");
    const byId = t(idKey);
    if (byId !== idKey) return byId;
    const verbKey = "cc_action_" + primary.verb;
    const byVerb = t(verbKey);
    if (byVerb !== verbKey) return byVerb;
    return primary.label;
  }

  private _localizeReason(code: string, module: string): string | null {
    // Try full dotted code: "installation.ready" → "cc_reason_installation_ready"
    const fullKey = "cc_reason_" + code.replace(/\./g, "_");
    const fullTranslated = t(fullKey);
    if (fullTranslated !== fullKey) {
      return fullTranslated.replace("{module}", module);
    }
    // Fallback to bare code: "installation.ready" → "ready" → "cc_reason_ready"
    const bare = code.replace(/^[a-z]+\./, "");
    const bareKey = "cc_reason_" + bare;
    const bareTranslated = t(bareKey);
    if (bareTranslated === bareKey) return null;
    return bareTranslated.replace("{module}", module);
  }

  /** Modules with real Python probe support. */
  private static _REAL_PROBE = new Set([
    "installation",
    "library",
    "ocr",
    "memory",
    "help",
  ]);
  /** Modules that have a navigation entry in the overview card grid. */
  private static _NAVIGABLE = new Set([
    "installation",
    "library",
    "ocr",
    "memory",
    "help",
  ]);

  _renderCard(
    container: HTMLElement,
    mod: CapabilityModule,
    envelope: ProbeEnvelope
  ): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    const env = envelope;
    const sevClass = this._sevClass(env.severity, env.activity_state);
    const isReal = PaperForgeSettingTab._REAL_PROBE.has(mod);
    const isNavigable = PaperForgeSettingTab._NAVIGABLE.has(mod);
    const card = container.createEl("div", {
      cls: "pf-cc-card pf-open-module-btn",
      attr: {
        role: "listitem",
        tabindex: "0",
        "data-module": mod,
        "aria-label": `${t("cc_module_" + mod)} — ${t(this._ccBadgeKey(env, mod))}`,
      },
    });

    // Header: name area with optional navigation entry
    const header = card.createEl("div", { cls: "pf-cc-card-header" });
    const nameArea = header.createEl("div", { cls: "pf-cc-card-name-area" });
    if (isNavigable) {
      // Navigation entry — Enter/Space or click opens module detail
      const openLabel =
        mod === "installation"
          ? t("module_detail_open_installation")
          : mod === "library"
            ? t("module_detail_open_library")
            : mod === "ocr"
              ? t("module_detail_open_ocr")
              : mod === "memory"
                ? t("module_detail_open_memory")
                : mod === "help"
                  ? t("module_detail_open_help")
                  : t("md_select_installation");
      const navBtn = nameArea.createEl("button", {
        cls: "pf-open-module-btn",
        text: t("cc_module_" + mod),
        attr: { "data-module": mod, "aria-label": openLabel },
      });
      navBtn.addEventListener("click", () => this._handleCardNavigation(mod));
      navBtn.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          this._handleCardNavigation(mod);
        }
      });
    } else {
      nameArea.createEl("div", {
        cls: "pf-cc-card-name",
        text: t("cc_module_" + mod),
      });
    }
    header.createEl("div", {
      cls: `pf-cc-card-badge pf-cc-card-badge--${sevClass}`,
      text: t(this._ccBadgeKey(env, mod)),
    });

    // Reason text — localized via code map, fallback to backend text
    // Placeholder modules (library, ocr, memory, maintenance) show "pending integration"
    let reasonText: string;
    if (!isReal) {
      reasonText = t("cc_reason_placeholder").replace(
        "{module}",
        t("cc_module_" + mod)
      );
    } else {
      const l10nReason = this._localizeReason(env.reason.code, mod);
      reasonText = l10nReason ?? env.reason.text;
    }
    card.createEl("div", { cls: "pf-cc-card-reason", text: reasonText });

    // Activity label + progress bar (DOM style.width, never inline attribute)
    if (env.activity_state === "running" && env.activity_label) {
      const activityRow = card.createEl("div", {
        cls: "pf-cc-card-activity",
        attr: { "aria-live": "polite" },
      });
      activityRow.createEl("span", { text: env.activity_label });
      if (env.activity_progress && env.activity_progress.total > 0) {
        const pct = Math.round(
          (env.activity_progress.current / env.activity_progress.total) * 100
        );
        const bar = activityRow.createEl("div", {
          cls: "pf-cc-card-progress",
          attr: {
            role: "progressbar",
            "aria-valuenow": String(env.activity_progress.current),
            "aria-valuemin": "0",
            "aria-valuemax": String(env.activity_progress.total),
          },
        });
        const fill = bar.createEl("div", { cls: "pf-cc-card-progress-fill" });
        fill.style.width = pct + "%";
      }
    }

    // Footer: action button + diagnostics
    const footer = card.createEl("div", { cls: "pf-cc-card-footer" });

    // Action button — route real probe actions through the shared dispatcher.
    if (isReal && env.action.primary && !isReadyEnvelope(env)) {
      const action = classifyCapabilityAction(env);
      const isCta = action.kind === "setup";
      const btnCls = isCta
        ? "pf-cc-card-action pf-cc-card-action--primary"
        : "pf-cc-card-action";
      const btn = footer.createEl("button", {
        cls: btnCls,
        text: action.label,
        attr: { "aria-label": action.label },
      });
      btn.addEventListener("click", () => {
        this._dispatchModuleAction(mod, env);
      });
    }

    // Diagnostics — native <details><summary> with localized field labels and values
    const details = card.createEl("details", { cls: "pf-cc-card-diagnostic" });
    details.createEl("summary", { text: t("cc_diagnostic_toggle") });
    const body = details.createEl("div", { cls: "pf-cc-card-diagnostic-body" });

    // Localized values
    const stateLabel =
      t("cc_state_" + env.capability_state) || env.capability_state;
    const sevLabel = t("cc_severity_" + env.severity) || env.severity;
    const activityLabel =
      t("cc_activity_" + env.activity_state) || env.activity_state;

    // Format updated_at with locale
    let dateLabel: string;
    try {
      dateLabel = new Date(env.updated_at).toLocaleString();
    } catch {
      dateLabel = env.updated_at;
    }

    body.createEl("div", { text: `${t("cc_diag_module")}: ${env.module}` });
    body.createEl("div", { text: `${t("cc_diag_state")}: ${stateLabel}` });
    body.createEl("div", { text: `${t("cc_diag_severity")}: ${sevLabel}` });
    body.createEl("div", {
      text: `${t("cc_diag_activity")}: ${activityLabel}`,
    });
    // Reason: localized text (or placeholder message) plus technical code in <code>
    const reasonRow = body.createEl("div");
    reasonRow.appendText(t("cc_diag_reason") + ": " + reasonText + " ");
    const codeEl = reasonRow.createEl("code", { text: env.reason.code });
    body.createEl("div", {
      text: `${t("cc_diag_ttl")}: ${String(env.ttl_seconds)}s`,
    });
    body.createEl("div", { text: `${t("cc_diag_updated")}: ${dateLabel}` });
  }

  /** Navigate from overview card to module detail or another tab. */
  /** Navigate from a card to its detail/maintenance/help destination. */
  _handleCardNavigation(mod: string): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") {
      this.activeTab =
        mod === "help"
          ? "overview"
          : mapLegacyTabToV21Tab("module-detail", mod);
      this._selectedDetailModule = "";
      this._persistNavMemory();
      this.display();
      return;
    }
    if (mod === "help") {
      this.activeTab = "help";
      this._attemptedProbes.delete("help");
      this._selectedDetailModule = "";
      this._focusTargetId = "div.pf-open-module-btn[data-module=help]";
    } else {
      this.activeTab = "module-detail";
      this._selectedDetailModule = mod;
      this._focusTargetId = "#pf-" + mod + "-detail-heading";
    }
    // #15: opening a detail IS a destination worth remembering, so persist
    // it (only when `_persistNavMemory` can reproduce it on restore). The
    // focus target above keeps `_restoreNavMemory` from overriding this
    // explicit navigation on the very first `display()`.
    this._persistNavMemory();
    this.display();
  }

  /**
   * Unified 1-Screen Control Center:
   * - Merges runtime & library into one core row (zero sub-page jumping)
   * - Inline accordion expansion for Library / OCR / Smart Retrieval / Agent
   * - Keeps deep-link _handleCardNavigation + _render*Detail API compatibility.
   */
  _renderControlCenter(containerEl: HTMLElement): void {
    if (this.plugin?.settings?.language) {
      setLanguage(this.app, this.plugin.settings.language);
    }
    const cc = containerEl.createEl("div", { cls: "pf-control-center" });
    const envelopes: Record<string, ProbeEnvelope> =
      this._capabilityState ?? {};
    const isZh = getActiveLang(this.app) === "zh";

    // ── Single Deterministic Decision-Tree Hero Card ──
    const nativeReady = this._isNativeEngineReady();
    if (nativeReady && this._kernelStateCache) {
      this._syncEnvelopesFromKernelState(this._kernelStateCache);
    }
    const liveEnvelopes: Record<string, ProbeEnvelope> =
      this._capabilityState ?? envelopes;
    let foundationEnv =
      liveEnvelopes["installation"] ?? createUnknownEnvelope("installation");
    if (!nativeReady && foundationEnv.user_state === "ready") {
      foundationEnv = this._setupRequiredEnvelope();
    }
    const libraryEnv =
      liveEnvelopes["library"] ?? createUnknownEnvelope("library");
    if (
      !this._zoteroDetectData &&
      !this._zoteroDetectBusy &&
      (libraryEnv.user_state !== "ready" ||
        Boolean(this.plugin.settings.zotero_data_dir))
    ) {
      this._maybeAutoDetectZotero();
    }
    const pfState = this.plugin as unknown as {
      isDaemonUpdating?: () => boolean;
      isRuntimeUpdating?: () => boolean;
      isSyncing?: () => boolean;
      isHealing?: () => boolean;
      getLiveTaskSummary?: (kind: "runtime" | "sync" | "heal") => {
        phaseText: string;
        current: number;
        total: number;
        startedAt: number | null;
      } | null;
      getQuarantinedBinDir?: () => string | null;
      dismissQuarantineBanner?: () => void;
      getLastAutoSyncError?: () => { message: string; at: number } | null;
      getUpgradePlanCache?: () => VaultUpgradePlanDto | null;
      isUpgradeBannerDismissed?: () => boolean;
      openUpgradeModal?: () => Promise<void>;
      dismissUpgradeBannerForSession?: () => void;
    };
    const upgradePlanForDecision = pfState.getUpgradePlanCache?.() ?? null;
    const manifestStateForDecision = upgradePlanForDecision?.manifest_state;
    const vaultHealing = Boolean(pfState.isHealing?.());
    const healSummary = vaultHealing
      ? (pfState.getLiveTaskSummary?.("heal") ?? null)
      : null;
    const healPending = manifestStateForDecision?.heal_pending === true;
    const heavyCutoverPending =
      Boolean(manifestStateForDecision) &&
      typeof manifestStateForDecision === "object" &&
      "heavy_cutover_pending" in manifestStateForDecision &&
      manifestStateForDecision.heavy_cutover_pending === true;
    const expectedVersion = this.plugin.manifest?.version ?? "";
    const paperCountRaw = (
      libraryEnv.details as Record<string, unknown> | undefined
    )?.["paper_count"];
    const snapRowsForCount = (
      this.plugin as unknown as {
        _baseSnapshotCache?: { rows?: Record<string, unknown> } | null;
      }
    )._baseSnapshotCache?.rows;
    const effectivePaperCount =
      typeof paperCountRaw === "number"
        ? paperCountRaw
        : snapRowsForCount
          ? Object.keys(snapRowsForCount).length
          : null;
    const runtimeActive =
      Boolean(pfState.isRuntimeUpdating?.()) || this._nativeEngineDownloading;
    const syncActive = Boolean(
      this._libraryRunning ||
      this.plugin._autoSyncRunning ||
      pfState.isSyncing?.()
    );
    const runtimeSummary = runtimeActive
      ? (pfState.getLiveTaskSummary?.("runtime") ?? null)
      : null;
    const syncSummary = syncActive
      ? (pfState.getLiveTaskSummary?.("sync") ?? null)
      : null;
    const activeSummary = runtimeActive ? runtimeSummary : syncSummary;
    const engineUpdateDetail = runtimeActive
      ? runtimeSummary?.phaseText || null
      : null;
    const activeStartedAt = activeSummary?.startedAt ?? null;
    const elapsedText = activeStartedAt
      ? t("live_elapsed_running").replace(
          "{elapsed}",
          formatElapsedDuration(activeStartedAt)
        )
      : null;
    const zoteroScopeRequired =
      this.plugin.settings.zotero_source_mode !== "bbt" &&
      Boolean(this._zoteroDetectData?.found) &&
      Array.isArray(this._zoteroDetectData?.collections) &&
      this._zoteroDetectData.collections.length > 0 &&
      evaluateZoteroImportScope({
        totalPapers: this._zoteroDetectData.total_papers,
        collections: this._zoteroDetectData.collections,
        selected: this.plugin.settings.zotero_selected_collections,
      }).requiresFolderChoice;

    const landingFacts = this._libraryLandingFacts();
    const decision = resolveSetupDecision({
      daemonUpdating: Boolean(pfState.isDaemonUpdating?.()),
      runtimeUpdating: runtimeActive,
      canCancelInstall: false,
      installWatchOnly: true,
      pdfReadableCount: landingFacts.pdfReadable,
      pdfMissingCount: landingFacts.pdfMissing,
      quarantinedBinDir: pfState.getQuarantinedBinDir?.() ?? null,
      upgradePlan: pfState.getUpgradePlanCache?.() ?? null,
      upgradeBannerDismissed: Boolean(pfState.isUpgradeBannerDismissed?.()),
      runtimePointer: null,
      expectedVersion,
      minEngineVersion: this._minEngineVersion(),
      installationEnv: foundationEnv,
      libraryEnv,
      isProbing: this._probing.size > 0 || this._silentRevalidating,
      zoteroDataDir: this.plugin.settings.zotero_data_dir || "",
      zoteroDetectedPapers: this._zoteroDetectData?.found
        ? this._zoteroDetectData.total_papers
        : null,
      zoteroScopeRequired,
      lastAutoSyncError: pfState.getLastAutoSyncError?.()?.message ?? null,
      paperCount: effectivePaperCount,
      librarySyncing: syncActive,
      engineUpdateDetail,
      syncDetail: syncSummary?.phaseText || null,
      progressCurrent:
        vaultHealing && !runtimeActive
          ? healSummary?.current
          : activeSummary?.current,
      progressTotal:
        vaultHealing && !runtimeActive
          ? healSummary?.total
          : activeSummary?.total,
      progressElapsedText:
        vaultHealing && !runtimeActive && healSummary?.startedAt
          ? t("live_elapsed_running").replace(
              "{elapsed}",
              formatElapsedDuration(healSummary.startedAt)
            )
          : elapsedText,
      vaultHealing,
      healDetail: healSummary?.phaseText || null,
      healPending,
      heavyCutoverPending,
      nativeEngineReady: nativeReady,
    });

    const dismissedLegacyNotice = Boolean(
      (this.plugin.settings as unknown as Record<string, unknown>)
        ?.dismissed_legacy_conflicts_notice
    );
    if (
      manifestStateForDecision?.legacy_conflicts_preserved &&
      !dismissedLegacyNotice
    ) {
      const isZhNotice = getActiveLang(this.app) === "zh";
      const banner = cc.createDiv({
        cls: "pf-legacy-conflict-banner",
        attr: { "data-pf-testid": "legacy-conflict-banner" },
      });
      banner.createEl("span", {
        cls: "pf-legacy-conflict-text",
        text: isZhNotice
          ? "历史版本迁移留下的旧版 OCR 目录备份已安全保留在 .paperforge/backups/legacy-conflicts/，不影响当前使用。"
          : "Legacy OCR backup from an earlier migration is safely kept in .paperforge/backups/legacy-conflicts/ (no impact on current usage).",
      });
      const actions = banner.createDiv({ cls: "pf-legacy-conflict-actions" });
      const openDirBtn = actions.createEl("button", {
        cls: "pf-set-btn is-ghost",
        text: isZhNotice ? "打开目录" : "Open Folder",
        attr: { type: "button" },
      });
      openDirBtn.addEventListener("click", () => {
        const vb =
          (
            this.app.vault.adapter as unknown as {
              basePath?: string;
            }
          )?.basePath || "";
        if (vb) {
          const target = path.join(
            vb,
            ".paperforge",
            "backups",
            "legacy-conflicts"
          );
          void (async () => {
            try {
              const electron = require("electron") as {
                shell?: { openPath?: (p: string) => Promise<string> };
              };
              const openErr = await electron?.shell?.openPath?.(target);
              if (typeof openErr === "string" && openErr.trim()) {
                pfNotify(
                  this,
                  isZhNotice
                    ? `无法打开备份目录（可能不存在或已被清理）：${openErr.trim()}`
                    : `Could not open backup folder (directory missing or already cleaned up): ${openErr.trim()}`
                );
              }
            } catch {
              // Non-Electron test environment
            }
          })();
        }
      });
      const dismissBtn = actions.createEl("button", {
        cls: "pf-set-btn is-ghost",
        text: isZhNotice ? "已核对，不再提示" : "Dismiss",
        attr: {
          type: "button",
          "data-pf-testid": "dismiss-legacy-conflict-btn",
        },
      });
      dismissBtn.addEventListener("click", () => {
        (this.plugin.settings as unknown as Record<string, unknown>)[
          "dismissed_legacy_conflicts_notice"
        ] = true;
        void this.plugin.saveSettings();
        banner.remove();
      });
    }
    const summaryEl = cc.createEl("div", {
      cls: "pf-cc-summary",
      attr: { "data-pf-decision": decision.id },
    });
    summaryEl.createEl("span", {
      cls: `pf-cc-summary-badge pf-cc-summary-badge--${decision.badgeCls}`,
      text: decision.badgeText,
    });

    const summaryCopy = summaryEl.createDiv({ cls: "pf-cc-summary-copy" });
    summaryCopy.createEl("strong", { text: decision.title });
    summaryCopy.createEl("span", { cls: "caption", text: decision.body });
    if (decision.progress) {
      const pWrap = summaryCopy.createDiv({ cls: "pf-cc-progress-wrap" });
      const bar = pWrap.createDiv({ cls: "pf-runtime-stage-bar" });
      const fill = bar.createDiv({ cls: "pf-runtime-stage-fill" });
      if (decision.progress.current > 0 && decision.progress.total > 0) {
        const pct = Math.max(
          12,
          Math.min(
            100,
            Math.round(
              (decision.progress.current / decision.progress.total) * 100
            )
          )
        );
        fill.style.width = `${pct}%`;
      } else {
        fill.classList.add("is-indeterminate");
      }
      const metaRow = pWrap.createDiv({ cls: "pf-cc-progress-meta" });
      metaRow.createEl("span", {
        text: decision.progress.detail || "",
      });
      const elSpan = metaRow.createEl("span", {
        text: decision.progress.elapsed || "",
      });
      // Live ticker must track the task whose progress is shown: during a
      // vault heal (no runtime update) that is the heal task, not sync.
      const liveStartedAt =
        vaultHealing && !runtimeActive
          ? (healSummary?.startedAt ?? null)
          : activeStartedAt;
      this._liveElapsedEl = elSpan;
      this._liveElapsedStartedAt = liveStartedAt;
      if (this._isOpen && !this._liveActivityTimer && liveStartedAt) {
        this._liveActivityTimer = setInterval(() => {
          if (
            !this._isOpen ||
            !this._liveElapsedEl ||
            !this._liveElapsedEl.isConnected ||
            !this._liveElapsedStartedAt
          ) {
            if (this._liveActivityTimer) {
              clearInterval(this._liveActivityTimer);
              this._liveActivityTimer = null;
            }
            return;
          }
          this._liveElapsedEl.textContent = t("live_elapsed_running").replace(
            "{elapsed}",
            formatElapsedDuration(this._liveElapsedStartedAt)
          );
        }, 1000);
      }
    } else {
      this._liveElapsedEl = null;
      this._liveElapsedStartedAt = null;
      if (this._liveActivityTimer) {
        clearInterval(this._liveActivityTimer);
        this._liveActivityTimer = null;
      }
    }
    if (decision.codeBlock) {
      summaryCopy.createEl("code", {
        cls: "pf-defender-path-code",
        text: decision.codeBlock,
      });
    }

    const runDecisionAction = (kind: string): void => {
      switch (kind) {
        case "cancel_install":
          this._nativeEngineDownloading = false;
          this.display();
          break;
        case "open_library": {
          const host = this.plugin as unknown as {
            openLiteratureBase?: () => Promise<void>;
          };
          void host.openLiteratureBase?.();
          break;
        }
        case "copy_quarantine_path":
          if (decision.codeBlock) {
            void navigator.clipboard
              ?.writeText?.(decision.codeBlock)
              .then(() => {
                pfNotify(this, t("main_defender_path_copied"));
              });
          }
          break;
        case "dismiss_quarantine":
          pfState.dismissQuarantineBanner?.();
          break;
        case "open_vault_upgrade":
          void pfState.openUpgradeModal?.();
          break;
        case "dismiss_vault_upgrade":
          pfState.dismissUpgradeBannerForSession?.();
          this.display();
          break;
        case "start_setup_step1":
          this._startSetupJourney(1);
          break;
        case "update_engine":
          this._downloadNativeEngine();
          break;
        case "refresh_status":
          this._refreshAllModules();
          break;
        case "repair_engine":
          this._startSetupJourney(1, true);
          break;
        case "connect_zotero":
          if (
            foundationEnv.user_state === "ready" &&
            this.plugin.settings._setup_complete !== false
          ) {
            this._handleCardNavigation("library");
          } else {
            this._startSetupJourney(2);
          }
          break;
        case "retry_sync":
          this._runManualSync();
          break;
        case "resume_heal": {
          const client = this.getClient();
          void (async () => {
            try {
              let accepted = false;
              if (typeof client?.daemonSubmitJob === "function") {
                const sub = await client
                  .daemonSubmitJob("upgrade.heal", { backfillOcr: true })
                  .catch(() => ({ accepted: false }));
                accepted = Boolean(sub?.accepted);
              }
              if (!accepted) {
                await client.vaultUpgradeHeal({ backfillOcr: true });
              }
            } catch {
              // Refresh below surfaces the still-pending state honestly.
            } finally {
              const host = this.plugin as unknown as {
                refreshUpgradePlan?: () => Promise<unknown>;
              };
              await host.refreshUpgradePlan?.().catch(() => undefined);
              this.display();
            }
          })();
          break;
        }
      }
    };

    const showReadySyncCta =
      decision.id === "ready" && !decision.secondaryAction && !syncActive;
    if (
      decision.primaryAction ||
      decision.secondaryAction ||
      showReadySyncCta
    ) {
      const actionRow = summaryEl.createDiv({ cls: "pf-cc-summary-actions" });
      if (decision.primaryAction) {
        const pAct = decision.primaryAction;
        renderActionButton(actionRow, {
          label: pAct.label,
          onClick: () => runDecisionAction(pAct.kind),
        });
      }
      if (decision.secondaryAction) {
        const sAct = decision.secondaryAction;
        renderActionButton(actionRow, {
          label: sAct.label,
          variant: "ghost",
          onClick: () => runDecisionAction(sAct.kind),
        });
      } else if (showReadySyncCta) {
        const syncBtn = renderActionButton(actionRow, {
          label: isZh ? "同步 Zotero" : "Sync Zotero",
          variant: "secondary",
          onClick: () => this._runManualSync(),
        });
        syncBtn.setAttribute("data-pf-testid", "cc-hero-sync-zotero");
      }
    }

    const summaryMeta = summaryEl.createDiv({ cls: "pf-cc-summary-meta" });
    const latest = Object.values(envelopes)
      .map((e) => e.updated_at)
      .filter((ts) => ts && ts !== new Date(0).toISOString())
      .sort()
      .pop();
    const isHeroBusy = Boolean(
      syncActive || runtimeActive || vaultHealing || this._silentRevalidating
    );
    summaryMeta.createEl("span", {
      text: syncActive
        ? isZh
          ? "同步完成后将自动更新状态"
          : "Status updates automatically when sync finishes"
        : this._silentRevalidating
          ? isZh
            ? "正在检查状态…"
            : "Checking status…"
          : latest
            ? (t("cc_last_checked") || "Checked: ") +
              new Date(latest).toLocaleString()
            : t("cc_checked_pending") || "Not checked yet",
    });

    const refreshBtn = summaryMeta.createEl("button", {
      cls: "pf-cc-summary-refresh",
      text: isHeroBusy
        ? syncActive
          ? isZh
            ? "同步中…"
            : "Syncing…"
          : isZh
            ? "刷新中…"
            : "Refreshing…"
        : t("cc_refresh_btn") || "Refresh status",
      attr: {
        type: "button",
        ...(isHeroBusy ? { disabled: "true", "aria-busy": "true" } : {}),
      },
    });
    if (!isHeroBusy) {
      refreshBtn.addEventListener("click", () => this._refreshAllModules());
    }

    if (this._pendingOrphans.length > 0 && decision.id === "ready") {
      const oBanner = cc.createDiv({
        cls: "pf-upgrade-banner pf-orphan-banner",
        attr: { "data-pf-testid": "settings-orphan-banner" },
      });
      const copy = oBanner.createDiv({ cls: "pf-upgrade-banner-copy" });
      copy.createEl("div", {
        cls: "pf-upgrade-banner-title",
        text: t("orphan_banner_title").replace(
          "{count}",
          String(this._pendingOrphans.length)
        ),
      });
      const reviewBtn = oBanner.createEl("button", {
        cls: "pf-action-btn",
        type: "button",
        text: t("orphan_banner_btn"),
        attr: { "data-pf-testid": "settings-orphan-review-btn" },
      });
      reviewBtn.addEventListener("click", () => {
        this._openOrphanModal(this._pendingOrphans);
      });
    }

    // ── Group 1: Core Setup (clean 1-line rows → click jumps to dedicated Module page) ──
    const coreHead = cc.createDiv({ cls: "pf-cc-section-head" });
    coreHead.createEl("div", {
      cls: "pf-cc-section-title",
      text: t("cc_group_core") || (isZh ? "核心基础" : "Core Setup"),
    });

    const daemonVer =
      this._kernelStateCache?.engine_capabilities?.daemon?.version || "";
    const versionTag =
      daemonVer ||
      this._runtimeStatusVersion ||
      this.plugin.manifest?.version ||
      "";
    const coreList = cc.createDiv({ cls: "pf-cc-module-list" });
    this._renderOverviewNavRow(
      coreList,
      "installation",
      t("cc_module_foundation") || (isZh ? "计算引擎" : "Compute Engine"),
      foundationEnv,
      versionTag
        ? nativeReady
          ? isZh
            ? `本地引擎 v${versionTag}`
            : `Local engine v${versionTag}`
          : isZh
            ? `本地服务 v${versionTag}`
            : `Local engine v${versionTag}`
        : undefined
    );
    this._renderOverviewNavRow(
      coreList,
      "library",
      t("cc_module_library") || (isZh ? "Zotero 文献库" : "Zotero Library"),
      libraryEnv,
      this.plugin.settings.zotero_data_dir || undefined
    );

    const ocrEnv = liveEnvelopes["ocr"] ?? createUnknownEnvelope("ocr");
    const memEnv = liveEnvelopes["memory"] ?? createUnknownEnvelope("memory");
    const ocrProvOverview = String(
      this.plugin.settings.ocr_provider || "paddleocr"
    ).toLowerCase();
    const ocrProbeUnready =
      ocrEnv.user_state === "setup_required" ||
      ocrEnv.user_state === "not_enabled" ||
      ocrEnv.capability_state === "missing_input" ||
      ocrEnv.reason?.code === "ocr.api_key_missing" ||
      ocrEnv.reason?.code === "ocr.not_configured";
    const ocrUnconfigured =
      ocrProvOverview !== "native_pdf" &&
      (!this.plugin.settings._paddleocr_configured || ocrProbeUnready);
    const isLocalMemOverview =
      Boolean(this.plugin.settings.local_embedding_enabled) &&
      ((this.plugin.settings.vector_db_provider_type || "").toLowerCase() ===
        "onnx_local" ||
        !this.plugin.settings.vector_db_provider_type);
    const hasCloudMemOverview = Boolean(
      this.plugin.settings._vector_db_configured
    );
    const memDetails = memEnv.details as Record<string, unknown> | undefined;
    const memVecRaw =
      memDetails?.["vector_count"] ??
      memDetails?.["indexed_count"] ??
      memDetails?.["chunks"];
    const memVecCount = typeof memVecRaw === "number" ? memVecRaw : null;
    const memUnconfigured = !isLocalMemOverview && !hasCloudMemOverview;
    const memPendingBuild =
      !memUnconfigured &&
      (memVecCount === 0 ||
        memEnv.user_state === "not_enabled" ||
        memEnv.user_state === "setup_required" ||
        memEnv.capability_state === "missing_input" ||
        memEnv.reason?.code === "memory.not_built" ||
        memEnv.reason?.code === "memory.empty");

    // ── Group 2: Research Compute & Extensions (clean 1-line rows → dedicated sub-pages) ──
    const optHead = cc.createDiv({ cls: "pf-cc-section-head" });
    optHead.createEl("div", {
      cls: "pf-cc-section-title",
      text:
        t("cc_group_ai") ||
        (isZh ? "科研计算服务与扩展" : "Research Compute & Extensions"),
    });
    if (ocrUnconfigured || memUnconfigured) {
      optHead.createEl("span", {
        cls: "caption",
        text: isZh
          ? "PaperForge 本身不收费；未配置不影响 Zotero 同步、PDF 阅读与批注。"
          : "PaperForge itself is free; unconfigured services do not affect Zotero sync, PDF reading, or annotations.",
      });
    }

    const optList = cc.createDiv({ cls: "pf-cc-module-list" });
    const rustOcrReport = this.plugin?._ocrUpgradesReport ?? null;
    const snapRowsArr = this.plugin?.getBaseSnapshotCache?.()?.rows
      ? (Object.values(this.plugin.getBaseSnapshotCache()!.rows) as Array<{
          has_pdf?: boolean;
          index_status?: string;
          ocr_status?: string;
        }>)
      : null;
    let snapWithPdf = 0;
    let snapNoPdf = 0;
    let snapOcrDone = 0;
    if (snapRowsArr && snapRowsArr.length > 0) {
      for (const r of snapRowsArr) {
        const missingPdf = isPaperMissingPdf(r);
        if (missingPdf) snapNoPdf += 1;
        else snapWithPdf += 1;
        if (r.ocr_status === "done") snapOcrDone += 1;
      }
    }
    const ocrOnCur = Number(ocrEnv.pipeline_version_summary?.on_current ?? 0);
    const counts = ocrEnv.ocr_counts;
    const ocrTot =
      snapRowsArr && snapRowsArr.length > 0
        ? snapWithPdf
        : (counts?.with_pdf ??
          Math.max(
            Number(
              ocrEnv.asset_refresh?.total_papers ??
                ocrEnv.pipeline_version_summary?.total ??
                0
            ),
            Number(rustOcrReport?.ocr_atoms?.total ?? 0)
          ));
    const ocrLocalUp =
      counts?.local_rebuildable ??
      Math.max(
        Number(
          ocrEnv.asset_refresh?.local_rebuildable ??
            ocrEnv.pipeline_version_summary?.stale ??
            0
        ),
        Number(rustOcrReport?.derived_only_count ?? 0)
      );
    const ocrAutoUpgrading = Boolean(this.plugin?._ocrAutoUpgradeInFlight);
    const ocrProg = this.plugin?._ocrProgress;
    const ocrHistDone = Number(
      (
        ocrEnv as unknown as {
          historical_activity?: { current?: number };
        }
      )?.historical_activity?.current ?? 0
    );
    const hasOcrPipelineStats = Boolean(
      ocrEnv.pipeline_version_summary &&
      (Number(ocrEnv.pipeline_version_summary.on_current ?? 0) > 0 ||
        Number(ocrEnv.pipeline_version_summary.total ?? 0) > 0)
    );
    const hasOcrHistStats = ocrHistDone > 0;
    const ocrParsedTotal: number | null = counts
      ? counts.parsed
      : snapRowsArr && snapRowsArr.length > 0
        ? snapOcrDone
        : hasOcrPipelineStats || hasOcrHistStats
          ? ocrTot > 0
            ? Math.min(
                ocrTot,
                Math.max(ocrOnCur + ocrLocalUp, ocrHistDone, ocrOnCur)
              )
            : Math.max(ocrOnCur + ocrLocalUp, ocrHistDone, ocrOnCur)
          : null;
    const ocrConflictCount = Number(
      counts?.source_conflict ??
        (ocrEnv.reason?.code === "ocr.source_conflict"
          ? ocrEnv.action?.primary?.scope_count
          : 0) ??
        0
    );
    const ocrPdfMissingCount = Number(
      counts?.pdf_missing ??
        (ocrEnv.reason?.code === "ocr.pdf_missing"
          ? ocrEnv.action?.primary?.scope_count
          : 0) ??
        0
    );
    const ocrActionReasonSuffix =
      ocrEnv.user_state === "action_required" &&
      ocrEnv.reason?.code === "ocr.source_conflict" &&
      ocrConflictCount > 0
        ? isZh
          ? ` · ${ocrConflictCount} 篇源文件冲突待核对`
          : ` · ${ocrConflictCount} source conflict(s) to review`
        : ocrEnv.user_state === "action_required" &&
            ocrEnv.reason?.code === "ocr.pdf_missing" &&
            ocrPdfMissingCount > 0
          ? isZh
            ? ` · ${ocrPdfMissingCount} 篇 PDF 文件缺失`
            : ` · ${ocrPdfMissingCount} PDF file(s) missing`
          : "";
    const ocrSentence = heavyCutoverPending
      ? t("ocr_legacy_migration_pending")
      : ocrUnconfigured
        ? isZh
          ? "将 PDF 转为结构化章节与图表资产（每篇通常只需解析一次，按需启用）"
          : "Convert PDFs into structured sections and figures (once per paper, optional)"
        : ocrAutoUpgrading && ocrProg && ocrProg.total > 0
          ? isZh
            ? `正在自动本地升级 OCR（${ocrProg.current}/${ocrProg.total} · 零 OCR 费用）…`
            : `Auto-upgrading local OCR (${ocrProg.current}/${ocrProg.total}, zero OCR cost)…`
          : ocrTot > 0 &&
              ocrParsedTotal !== null &&
              ocrEnv.user_state === "action_required" &&
              ocrEnv.reason?.code === "ocr.incomplete"
            ? isZh
              ? `已完成 ${ocrParsedTotal}/${ocrTot} 篇 · ${Math.max(1, Number(ocrEnv.action?.primary?.scope_count ?? 1))} 篇结构产物待本地补全（零 OCR 费用）`
              : `${ocrParsedTotal}/${ocrTot} parsed · ${Math.max(1, Number(ocrEnv.action?.primary?.scope_count ?? 1))} need local repair`
            : ocrTot > 0 && ocrParsedTotal !== null
              ? isZh
                ? `已解析 ${ocrParsedTotal}/${ocrTot} 篇${ocrLocalUp > 0 ? ` · ${ocrLocalUp} 篇可零费用本地升级` : ""}${ocrActionReasonSuffix}`
                : `${ocrParsedTotal}/${ocrTot} parsed${ocrLocalUp > 0 ? ` · ${ocrLocalUp} upgradable` : ""}${ocrActionReasonSuffix}`
              : undefined;
    const ocrDisplayEnv: ProbeEnvelope = ocrUnconfigured
      ? {
          ...ocrEnv,
          capability_state: "missing_input",
          user_state: "setup_required",
          severity: "warning",
        }
      : ocrEnv;
    const effNoPdfCount =
      snapRowsArr && snapRowsArr.length > 0 ? snapNoPdf : (counts?.no_pdf ?? 0);
    this._renderOverviewNavRow(
      optList,
      "ocr",
      t("cc_module_ocr") ||
        (isZh ? "文献解析服务 (OCR)" : "Document Parsing (OCR)"),
      ocrDisplayEnv,
      !heavyCutoverPending && effNoPdfCount > 0
        ? [
            ocrSentence,
            isZh ? `${effNoPdfCount} 篇无 PDF` : `${effNoPdfCount} without PDF`,
          ]
            .filter(Boolean)
            .join(" · ")
        : ocrSentence,
      ocrUnconfigured ? (isZh ? "待配置" : "Setup needed") : undefined
    );

    const rawLocalModel = String(
      this.plugin.settings.vector_db_api_model || ""
    ).trim();
    const localModelShort =
      (rawLocalModel.includes("/")
        ? rawLocalModel.split("/").pop()
        : rawLocalModel) || "potion-multilingual-128M";
    const memSentence = memUnconfigured
      ? isZh
        ? "建立全文与图表语义关联，支持本地离线模型或云端 API（按需启用）"
        : "Enable semantic fulltext search via local offline model or cloud API (optional)"
      : memPendingBuild
        ? isLocalMemOverview
          ? isZh
            ? `本地离线模型（${localModelShort}）· 向量索引待构建`
            : `Local offline model (${localModelShort}) · Vector index not built yet`
          : isZh
            ? "向量索引待构建，可前往「解析与检索」构建索引"
            : "Vector index not built yet — build in Parsing & Search"
        : isLocalMemOverview
          ? isZh
            ? `本地离线模型（${localModelShort}）· ${this._getModuleConsequence("memory", memEnv)}`
            : `Local offline model (${localModelShort}) · ${this._getModuleConsequence("memory", memEnv)}`
          : this.plugin.settings.vector_db_api_model
            ? `${this.plugin.settings.vector_db_api_model} · ${this._getModuleConsequence("memory", memEnv)}`
            : undefined;
    const memDisplayEnv: ProbeEnvelope = memUnconfigured
      ? {
          ...memEnv,
          capability_state: "missing_input",
          user_state: "not_enabled",
          severity: "unknown",
        }
      : memPendingBuild
        ? {
            ...memEnv,
            capability_state: "missing_input",
            user_state: "not_enabled",
            severity: "unknown",
          }
        : memEnv;
    const memBadgeOverride = memUnconfigured
      ? isZh
        ? "未配置（按需）"
        : "Optional"
      : memPendingBuild
        ? isZh
          ? "待构建"
          : "Pending build"
        : undefined;
    this._renderOverviewNavRow(
      optList,
      "memory",
      t("cc_module_memory") ||
        (isZh ? "语义检索服务 (Embedding)" : "Smart Retrieval (Embedding)"),
      memDisplayEnv,
      memSentence,
      memBadgeOverride
    );

    const agentEnv = this._getAgentPlaceholderEnvelope();
    const agentPresence = this._getEffectiveAgentPresence();
    this._renderOverviewNavRow(
      optList,
      "agent",
      t("cc_module_agent") || "AI Agent 技能",
      agentEnv,
      this._getAgentPresenceSentence(agentPresence)
    );
  }

  private _renderOverviewNavRow(
    listEl: HTMLElement,
    mod: string,
    label: string,
    env: ProbeEnvelope,
    sentenceOverride?: string,
    badgeLabelOverride?: string
  ): void {
    const agentPresence =
      mod === "agent" ? this._getEffectiveAgentPresence() : null;
    const isZhRow = getActiveLang(this.app) === "zh";
    const isStaleMemoryReady =
      mod === "memory" &&
      env.user_state === "ready" &&
      env.reason?.code === "memory.index_stale";
    const effectiveBadgeState: ProbeEnvelope["user_state"] = isStaleMemoryReady
      ? "action_required"
      : env.user_state;
    const effectiveBadgeLabel =
      badgeLabelOverride ??
      (isStaleMemoryReady
        ? isZhRow
          ? "待重建"
          : "Rebuild needed"
        : this._getUserStateLabel(env.user_state));
    const row = listEl.createEl("div", {
      cls: "pf-cc-module-card pf-open-module-btn pf-cc-nav-row",
      attr: {
        "data-module": mod,
        "aria-label":
          label +
          " — " +
          (agentPresence
            ? this._formatAgentPresenceBadgeText(agentPresence, false)
            : effectiveBadgeLabel),
        role: "button",
        tabindex: "0",
      },
    });
    row.createEl("span", { cls: "pf-cc-card-name", text: label });
    if (agentPresence) {
      this._renderAgentPresenceBadge(row, agentPresence, false, {
        compactOverview: true,
      });
    } else {
      const badgeEl = renderStatusBadge(
        row,
        effectiveBadgeState,
        effectiveBadgeLabel
      );
      if (isStaleMemoryReady) {
        badgeEl.setAttribute(
          "title",
          isZhRow
            ? "文献库元数据或索引已变化，点击进入详情页刷新元数据索引。"
            : "Library metadata changed since last index build; click to refresh."
        );
      }
    }
    const agentCompactSentence =
      agentPresence &&
      agentPresence.state === "configured_idle" &&
      !agentPresence.has_connected_before
        ? isZhRow
          ? "打开 AI 对话即生效"
          : "Active when AI chat opens"
        : undefined;
    row.createEl("span", {
      cls: "pf-cc-card-sentence",
      text:
        sentenceOverride ??
        agentCompactSentence ??
        this._getModuleConsequence(mod, env),
    });
    const metricText =
      env.user_state === "ready" &&
      env.action?.primary?.scope_count &&
      env.action.primary.scope_count > 1
        ? (t("cc_metric_papers") || "Papers: ") + env.action.primary.scope_count
        : "";
    row.createEl("span", {
      cls: "pf-cc-card-metric",
      text: metricText,
    });
    row.createEl("span", {
      cls: "pf-cc-card-arrow",
      text: "\u203A",
    });

    const openPage = () => this._handleCardNavigation(mod);
    row.addEventListener("click", openPage);
    row.addEventListener("keydown", (ev: KeyboardEvent) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        openPage();
      }
    });
  }

  /** Dedicated Appearance & Experience tab (keeps Overview calm and uncluttered). */
  _renderAppearanceTab(containerEl: HTMLElement): void {
    const page = containerEl.createDiv({ cls: "pf-appearance-page" });
    const head = page.createDiv({ cls: "pf-settings-page-head" });
    head.createDiv({
      cls: "pf-settings-page-title",
      text: t("cc_appearance_heading") || "Appearance & Experience",
      attr: { role: "heading", "aria-level": "2" },
    });
    head.createEl("p", {
      cls: "pf-settings-page-lede",
      text:
        t("cc_appearance_lede") ||
        "Adjust theme palette, translucent surfaces, and motion preferences.",
    });

    // Save-status region (aria-live): shows Saving…, or the failure with a
    // Retry button. A failed save reverts the control so the visible state
    // never claims a value that was not persisted.
    const statusEl = page.createDiv({
      cls: "pf-appearance-status",
      attr: {
        "aria-live": "polite",
        "data-pf-testid": "appearance-save-status",
      },
    });
    const statusText = statusEl.createSpan({
      cls: "pf-appearance-status-text pf-tnum",
    });
    const retryBtn = statusEl.createEl("button", {
      cls: "pf-btn pf-btn-secondary pf-appearance-retry-btn",
      text: t("ease_retry_save"),
      attr: {
        type: "button",
        hidden: "true",
        "data-pf-testid": "appearance-save-retry",
      },
    }) as HTMLButtonElement;

    type ApplyRevert = { apply: () => void; revert: () => void };
    let failedPair: ApplyRevert | null = null;
    const runSave = async (pair: ApplyRevert): Promise<void> => {
      const controls = page.querySelectorAll<
        HTMLInputElement | HTMLSelectElement
      >("input,select");
      controls.forEach((control) => (control.disabled = true));
      statusText.textContent = t("ease_saving");
      statusEl.classList.add("is-saving");
      statusEl.classList.remove("is-error");
      retryBtn.hidden = true;
      try {
        pair.apply();
        (
          this.plugin as unknown as { applyUiThemeMode?: () => void }
        ).applyUiThemeMode?.();
        await this.plugin.saveSettings();
        statusText.textContent = "";
        statusEl.classList.remove("is-saving");
        failedPair = null;
      } catch {
        pair.revert();
        (
          this.plugin as unknown as { applyUiThemeMode?: () => void }
        ).applyUiThemeMode?.();
        statusEl.classList.remove("is-saving");
        statusEl.classList.add("is-error");
        statusText.textContent = t("ease_save_failed");
        retryBtn.hidden = false;
        failedPair = pair;
      } finally {
        controls.forEach((control) => (control.disabled = false));
      }
    };
    retryBtn.addEventListener("click", () => {
      if (failedPair) void runSave(failedPair);
    });

    const appearanceGroup = page.createDiv({ cls: "pf-cc-appearance-group" });

    // Language switcher (Auto / 中文 / English) persisted in settings.language
    const isZhPref = getActiveLang(this.app) === "zh";
    const langBar = appearanceGroup.createDiv({ cls: "pf-cc-theme-bar" });
    const langCopy = langBar.createDiv({ cls: "pf-cc-theme-copy" });
    langCopy.createEl("label", {
      cls: "pf-cc-theme-label",
      text: isZhPref ? "界面语言" : "Language",
      attr: { for: "pf-settings-language" },
    });
    langCopy.createEl("div", {
      cls: "pf-cc-theme-desc",
      text: isZhPref
        ? "切换 PaperForge 界面显示语言（自动跟随 Obsidian 或手动指定）"
        : "Choose PaperForge display language (follow Obsidian automatically or override)",
    });
    const langSelect = langBar.createEl("select", {
      cls: "dropdown pf-select pf-cc-theme-select",
      attr: {
        id: "pf-settings-language",
        "data-pf-testid": "settings-language-select",
        "aria-label": isZhPref ? "界面语言" : "Language",
      },
    }) as HTMLSelectElement;
    for (const [val, label] of [
      ["auto", isZhPref ? "自动（跟随 Obsidian）" : "Auto (Follow Obsidian)"],
      ["zh", "中文"],
      ["en", "English"],
    ] as const) {
      const opt = langSelect.createEl("option", { text: label });
      opt.value = val;
    }
    const rawLang = (this.plugin.settings.language || "").trim().toLowerCase();
    const persistedPref = getLanguagePreference();
    const curLangVal: LanguagePreference = rawLang.startsWith("zh")
      ? "zh"
      : rawLang.startsWith("en")
        ? "en"
        : persistedPref;
    langSelect.value = curLangVal;
    langSelect.addEventListener("change", () => {
      const nextVal: LanguagePreference =
        langSelect.value === "zh" || langSelect.value === "en"
          ? langSelect.value
          : "auto";
      const prevRaw = this.plugin.settings.language || "";
      const prevPref: LanguagePreference = prevRaw
        .trim()
        .toLowerCase()
        .startsWith("zh")
        ? "zh"
        : prevRaw.trim().toLowerCase().startsWith("en")
          ? "en"
          : "auto";
      const nextStored = nextVal === "auto" ? "" : nextVal;
      void runSave({
        apply: () => {
          this.plugin.settings.language = nextStored;
          setLanguagePreference(nextVal, this.app);
          langSelect.value = nextVal;
        },
        revert: () => {
          this.plugin.settings.language = prevRaw;
          setLanguagePreference(prevPref, this.app);
          langSelect.value = curLangVal;
        },
      }).then(() => {
        if (this.plugin.settings.language === nextStored) {
          this.display();
          (
            this.plugin as unknown as { _emitStateChanged?: () => void }
          )?._emitStateChanged?.();
        }
      });
    });

    const themeBar = appearanceGroup.createDiv({ cls: "pf-cc-theme-bar" });
    const themeCopy = themeBar.createDiv({ cls: "pf-cc-theme-copy" });
    themeCopy.createEl("label", {
      cls: "pf-cc-theme-label",
      text: t("settings_theme_label"),
      attr: { for: "pf-settings-theme-mode" },
    });
    themeCopy.createEl("div", {
      cls: "pf-cc-theme-desc",
      text: t("settings_theme_desc"),
    });
    const themeSelect = themeBar.createEl("select", {
      cls: "dropdown pf-select pf-cc-theme-select",
      attr: {
        id: "pf-settings-theme-mode",
        "data-pf-testid": "settings-theme-mode",
        "aria-label": t("settings_theme_label"),
      },
    }) as HTMLSelectElement;
    for (const [val, label] of [
      ["obsidian", t("settings_theme_obsidian")],
      ["asterlab", t("settings_theme_asterlab")],
      ["zinc", t("settings_theme_zinc")],
      ["warm", t("settings_theme_warm")],
    ] as const) {
      const opt = themeSelect.createEl("option", { text: label });
      opt.value = val;
    }
    const curTheme = this.plugin.settings.ui_theme_mode;
    themeSelect.value =
      curTheme === "asterlab"
        ? "asterlab"
        : curTheme === "zinc"
          ? "zinc"
          : curTheme === "warm"
            ? "warm"
            : "obsidian";
    themeSelect.addEventListener("change", () => {
      const nextValue = themeSelect.value;
      const next =
        nextValue === "asterlab"
          ? "asterlab"
          : nextValue === "zinc"
            ? "zinc"
            : nextValue === "warm"
              ? "warm"
              : "obsidian";
      void runSave({
        apply: () => {
          this.plugin.settings.ui_theme_mode = next;
          themeSelect.value = nextValue;
        },
        revert: () => {
          this.plugin.settings.ui_theme_mode =
            curTheme === "asterlab"
              ? "asterlab"
              : curTheme === "zinc"
                ? "zinc"
                : curTheme === "warm"
                  ? "warm"
                  : "obsidian";
          themeSelect.value =
            curTheme === "asterlab"
              ? "asterlab"
              : curTheme === "zinc"
                ? "zinc"
                : curTheme === "warm"
                  ? "warm"
                  : "obsidian";
        },
      });
    });

    const densityRow = appearanceGroup.createDiv({ cls: "pf-cc-theme-bar" });
    const densityCopy = densityRow.createDiv({ cls: "pf-cc-theme-copy" });
    densityCopy.createEl("label", {
      cls: "pf-cc-theme-label",
      text: t("settings_density_label"),
      attr: { for: "pf-settings-density-mode" },
    });
    densityCopy.createEl("div", {
      cls: "pf-cc-theme-desc",
      text: t("settings_density_desc"),
    });
    const densitySelect = densityRow.createEl("select", {
      cls: "dropdown pf-select pf-cc-theme-select",
      attr: {
        id: "pf-settings-density-mode",
        "data-pf-testid": "settings-density-mode",
        "aria-label": t("settings_density_label"),
      },
    }) as HTMLSelectElement;
    for (const [val, label] of [
      ["compact", t("settings_density_compact")],
      ["default", t("settings_density_default")],
      ["comfortable", t("settings_density_comfortable")],
    ] as const) {
      const opt = densitySelect.createEl("option", { text: label });
      opt.value = val;
    }
    const curDensity = this.plugin.settings.ui_density;
    densitySelect.value =
      curDensity === "compact"
        ? "compact"
        : curDensity === "comfortable"
          ? "comfortable"
          : "default";
    densitySelect.addEventListener("change", () => {
      const nextValue = densitySelect.value;
      const next =
        nextValue === "compact"
          ? "compact"
          : nextValue === "comfortable"
            ? "comfortable"
            : "default";
      const prev =
        curDensity === "compact"
          ? "compact"
          : curDensity === "comfortable"
            ? "comfortable"
            : "default";
      void runSave({
        apply: () => {
          this.plugin.settings.ui_density = next;
          densitySelect.value = nextValue;
        },
        revert: () => {
          this.plugin.settings.ui_density = prev;
          densitySelect.value = prev;
        },
      });
    });

    // Advanced visual & accessibility tweaks tucked inside collapsed details (zero clutter)
    const isZhApp = getActiveLang(this.app) === "zh";
    const moreDet = page.createEl("details", {
      cls: "pf-adv-inline-details pf-appearance-more",
      attr: { "data-pf-testid": "settings-appearance-more" },
    });
    moreDet.createEl("summary", {
      text: isZhApp
        ? "视觉细节与无障碍（毛玻璃 / 减弱动效）▾"
        : "Visual effects & accessibility (Glass / Reduce motion) ▾",
    });
    const moreGroup = moreDet.createDiv({ cls: "pf-cc-appearance-group" });

    const glassRow = moreGroup.createDiv({ cls: "pf-cc-theme-bar" });
    const glassCopy = glassRow.createDiv({ cls: "pf-cc-theme-copy" });
    glassCopy.createEl("label", {
      cls: "pf-cc-theme-label",
      text: t("settings_liquid_glass_label"),
      attr: { for: "pf-settings-liquid-glass" },
    });
    glassCopy.createEl("div", {
      cls: "pf-cc-theme-desc",
      attr: { id: "pf-settings-liquid-glass-desc" },
      text: t("settings_liquid_glass_desc"),
    });
    const glassSwitch = glassRow.createEl("input", {
      type: "checkbox",
      cls: "pf-switch",
      attr: {
        id: "pf-settings-liquid-glass",
        role: "switch",
        "aria-label": t("settings_liquid_glass_name"),
        "aria-describedby": "pf-settings-liquid-glass-desc",
        "data-pf-testid": "settings-liquid-glass",
      },
    }) as HTMLInputElement;
    glassSwitch.checked = this.plugin.settings.ui_liquid_glass === true;
    glassSwitch.setAttribute("aria-checked", String(glassSwitch.checked));
    glassSwitch.addEventListener("change", () => {
      const next = glassSwitch.checked;
      const prev = this.plugin.settings.ui_liquid_glass === true;
      glassSwitch.setAttribute("aria-checked", String(next));
      void runSave({
        apply: () => {
          this.plugin.settings.ui_liquid_glass = next;
          glassSwitch.checked = next;
          glassSwitch.setAttribute("aria-checked", String(next));
        },
        revert: () => {
          this.plugin.settings.ui_liquid_glass = prev;
          glassSwitch.checked = prev;
          glassSwitch.setAttribute("aria-checked", String(prev));
        },
      });
    });

    const motionRow = moreGroup.createDiv({ cls: "pf-cc-theme-bar" });
    const motionCopy = motionRow.createDiv({ cls: "pf-cc-theme-copy" });
    motionCopy.createEl("label", {
      cls: "pf-cc-theme-label",
      text: t("settings_reduce_motion_label"),
      attr: { for: "pf-settings-reduce-motion" },
    });
    motionCopy.createEl("div", {
      cls: "pf-cc-theme-desc",
      attr: { id: "pf-settings-reduce-motion-desc" },
      text: t("settings_reduce_motion_desc"),
    });
    const motionSwitch = motionRow.createEl("input", {
      type: "checkbox",
      cls: "pf-switch",
      attr: {
        id: "pf-settings-reduce-motion",
        role: "switch",
        "aria-label": t("settings_reduce_motion_name"),
        "aria-describedby": "pf-settings-reduce-motion-desc",
        "data-pf-testid": "settings-reduce-motion",
      },
    }) as HTMLInputElement;
    motionSwitch.checked = this.plugin.settings.reduce_motion === true;
    motionSwitch.setAttribute("aria-checked", String(motionSwitch.checked));
    motionSwitch.addEventListener("change", () => {
      const next = motionSwitch.checked;
      const prev = this.plugin.settings.reduce_motion === true;
      motionSwitch.setAttribute("aria-checked", String(next));
      void runSave({
        apply: () => {
          this.plugin.settings.reduce_motion = next;
          motionSwitch.checked = next;
          motionSwitch.setAttribute("aria-checked", String(next));
        },
        revert: () => {
          this.plugin.settings.reduce_motion = prev;
          motionSwitch.checked = prev;
          motionSwitch.setAttribute("aria-checked", String(prev));
        },
      });
    });
  }

  /** Derive Agent availability from live MCP session presence (never fake-green). */
  _getAgentPlaceholderEnvelope(): ProbeEnvelope {
    const presence = this._getEffectiveAgentPresence();
    const isLive = presence.state === "connected" || presence.state === "ready";
    const isIdle = presence.state === "configured_idle";
    const isStandby = isIdle && Boolean(presence.has_connected_before);
    const isHealthy = isLive || isStandby;
    return {
      schema_version: 2,
      module: "agent",
      capability_state: isHealthy ? "ready" : "needs_action",
      activity_state: "idle",
      activity_label: null,
      activity_progress: null,
      severity: isHealthy ? "ok" : isIdle ? "unknown" : "warning",
      reason: {
        code:
          presence.state === "ready"
            ? "agent.ready"
            : presence.state === "connected"
              ? "agent.connected"
              : isStandby
                ? "agent.standby"
                : isIdle
                  ? "agent.configured_idle"
                  : "agent.unconnected",
        text: this._getAgentPresenceSentence(presence),
      },
      action: { primary: null },
      notices: [],
      user_state: isHealthy
        ? "ready"
        : isIdle
          ? "action_required"
          : "not_enabled",
      capability_kind: "optional",
      maintenance_eligible: false,
      user_visible_failure: false,
      user_impact: null,
      updated_at: new Date().toISOString(),
      ttl_seconds: 300,
    };
  }

  /** #86: Plain-language consequence based on module state. */
  _getUserStateLabel(state: string): string {
    return t("cc_badge_" + state);
  }

  _getModuleConsequence(mod: string, env: ProbeEnvelope): string {
    // A missing runtime blocks every downstream module: say that instead of
    // the generic "needs configuration" sentence for this module.
    if (env.reason?.code === "installation.required") {
      return env.reason.text || t("module_blocked_by_runtime");
    }
    const state =
      env.user_state ??
      (env.capability_state === "ready" ? "ready" : "action_required");
    // A ready module that carries a notice has something specific to say
    // ("19 of 968 papers have no OCR output yet") — prefer it over the
    // generic ready sentence.
    const hasNotice = (env.notices ?? []).length > 0;
    if (!(state === "ready" && hasNotice)) {
      const key = "cc_consequence_" + mod + "_" + state;
      const translated = t(key);
      if (translated && translated !== key) return translated;
    }
    const reason = this._localizeReason(
      env.reason?.code ?? "",
      this._getUserModuleName(mod)
    );
    if (reason) return reason;
    const fallbackKey = "cc_consequence_" + state;
    const fallback = t(fallbackKey);
    return fallback !== fallbackKey ? fallback : t("cc_consequence_default");
  }

  /** #85: Refresh all operational modules. */
  _refreshAllModules(): void {
    void (
      this.plugin as unknown as {
        reconcileDaemonJobs?: () => Promise<void>;
      }
    ).reconcileDaemonJobs?.();
    this._refreshAllReadModels();
  }

  /**
   * #161 acceptance: any completed mutation invalidates the whole read-model
   * cache (all six envelopes + detail cache) and re-probes via `probe all`.
   * #144: no dependency map — invalidate everything, refresh everything.
   * Stale actions stay disabled until fresh envelopes land (last-known kept).
   */
  _refreshAllReadModels(
    lastLibraryExitCodeOrOpts?:
      | number
      | {
          lastLibraryExitCode?: number;
          silent?: boolean;
          background?: boolean;
          allowClosed?: boolean;
        }
  ): void {
    const background =
      typeof lastLibraryExitCodeOrOpts === "object" &&
      lastLibraryExitCodeOrOpts?.background === true;
    const allowClosed =
      typeof lastLibraryExitCodeOrOpts === "object" &&
      lastLibraryExitCodeOrOpts?.allowClosed === true;
    if (background && !this._isOpen && !allowClosed) {
      // Settings is closed: mark dirty without spawning Python probeAll or rebuilding hidden DOM
      this._readModelsDirty = true;
      return;
    }
    const lastLibraryExitCode =
      typeof lastLibraryExitCodeOrOpts === "number"
        ? lastLibraryExitCodeOrOpts
        : lastLibraryExitCodeOrOpts?.lastLibraryExitCode;
    const silent =
      typeof lastLibraryExitCodeOrOpts === "object" &&
      lastLibraryExitCodeOrOpts?.silent === true;
    if (background && this._isOpen && !allowClosed) {
      // Coalesce bursts of background terminal/notice events into ONE probeAll
      // instead of spawning a fresh Python probe per event while Settings is open.
      this._readModelsDirty = true;
      if (this._backgroundReadModelsTimer) {
        clearTimeout(this._backgroundReadModelsTimer);
      }
      this._backgroundReadModelsTimer = setTimeout(() => {
        this._backgroundReadModelsTimer = null;
        if (!this._isOpen) return;
        this._refreshAllReadModels({
          silent,
          background: true,
          allowClosed: true,
        });
      }, 600);
      return;
    }
    const client = this.getClient();
    if (!client || typeof client.probeAll !== "function") {
      this._probing.clear();
      this._silentRevalidating = false;
      return;
    }
    if (!silent) {
      client.invalidateCache?.();
      invalidateV21ClientCaches(client, "all");
      this._storageSnapshotCache = null;
      this._storageSnapshotInflight = null;
      this._realProbedModules.clear();
    }
    const vp =
      (this.app.vault.adapter as unknown as { basePath?: string }).basePath ??
      "";
    if (!vp) {
      this._probing.clear();
      return;
    }
    this._probing.clear();
    if (!this._isNativeEngineReady()) {
      this._capabilityState ??= {};
      for (const mod of CAPABILITY_MODULES) {
        if (mod !== "installation") {
          this._capabilityState[mod] = createInvalidEnvelope(mod);
        }
      }
      this._updateCapabilityEnvelope(
        "installation",
        this._setupRequiredEnvelope()
      );
      return;
    }

    const fingerprintState = (
      state?: Record<string, ProbeEnvelope> | null
    ): string =>
      JSON.stringify(
        CAPABILITY_MODULES.map((m) => {
          const e = state?.[m];
          return e
            ? [
                m,
                e.user_state,
                e.capability_state,
                e.reason?.code,
                e.action?.primary?.action_id,
                e.details,
              ]
            : [m];
        })
      );
    const hasCachedState = Boolean(
      this._capabilityState && Object.keys(this._capabilityState).length > 0
    );
    const coalesceAll = silent || hasCachedState;
    const prevFingerprint = coalesceAll
      ? fingerprintState(this._capabilityState)
      : "";
    const gen = ++this._refreshGeneration;

    if (coalesceAll) {
      this._silentRevalidating = true;
    } else {
      for (const mod of CAPABILITY_MODULES) {
        this._probing.add(mod);
      }
    }
    // Older runtimes accept expected-version on the installation probe but
    // ignore it in probe all. Keep `probe("installation")` strictly authoritative
    // and decoupled from slow full-vault `probeAll()`.
    const minEngine = this._minEngineVersion();
    const engineOpt = minEngine ? { minEngineVersion: minEngine } : {};

    const storeModuleEnvelope = (
      mod: CapabilityModule,
      env: ProbeEnvelope
    ): boolean => {
      if (!isValidEnvelope(env, mod)) return false;
      this._capabilityState = this._capabilityState ?? {};
      const prevMod = this._capabilityState[mod];
      if (
        silent &&
        prevMod?.user_state === "ready" &&
        env.user_state === "detection_failed"
      ) {
        return false;
      }
      this._capabilityState[mod] = env;
      this._realProbedModules.add(mod);
      return true;
    };

    const instPromise = client
      .probe("installation", {
        expectedVersion: this.plugin.manifest?.version,
        ...engineOpt,
      })
      .then((installation) => {
        if (gen !== this._refreshGeneration) return;
        this._probing.delete("installation");
        const valid = isValidEnvelope(installation, "installation");
        const env = valid
          ? installation
          : createInvalidEnvelope("installation");
        const applied = storeModuleEnvelope("installation", env);
        if (!coalesceAll && applied) {
          this._persistCapabilityState();
          this._scheduleDisplay();
        }
      })
      .catch(() => {
        if (gen !== this._refreshGeneration) return;
        this._probing.delete("installation");
        // Always store the failure: silently swallowing it leaves the
        // epoch no_probe envelope wedged forever (storeModuleEnvelope
        // already protects a ready envelope during silent refresh).
        storeModuleEnvelope(
          "installation",
          createInvalidEnvelope("installation")
        );
        if (!silent && !coalesceAll) {
          this._persistCapabilityState();
          this._scheduleDisplay();
        }
      });

    const allPromise = client
      .probeAll({
        expectedVersion: this.plugin.manifest?.version,
        ...engineOpt,
      })
      .then((data) => {
        if (gen !== this._refreshGeneration) return;
        for (const mod of CAPABILITY_MODULES) {
          if (mod !== "installation") {
            this._probing.delete(mod);
          }
        }
        const modules = data.modules ?? {};
        for (const [mod, env] of Object.entries(modules)) {
          if (mod === "installation") {
            continue;
          }
          storeModuleEnvelope(mod as CapabilityModule, env as ProbeEnvelope);
        }
        if (lastLibraryExitCode != null && lastLibraryExitCode !== 0) {
          this._probeModule("library", lastLibraryExitCode);
        }
        const maint = (data.modules?.["maintenance"] ??
          null) as unknown as Record<string, unknown> | null;
        const orphanInfo = (maint?.orphan ?? {}) as {
          count?: number;
          orphans?: { key: string; title?: string }[];
        };
        const orphanCount = orphanInfo.count ?? 0;
        const nextOrphans = orphanCount > 0 ? (orphanInfo.orphans ?? []) : [];
        const orphanChanged = orphanCount !== this._lastOrphanCount;
        this._pendingOrphans = nextOrphans;
        this._lastOrphanCount = orphanCount;
        return { orphanChanged };
      })
      .catch(() => {
        if (gen !== this._refreshGeneration) return { orphanChanged: false };
        for (const mod of CAPABILITY_MODULES) {
          if (mod !== "installation") {
            this._probing.delete(mod);
          }
        }
        return { orphanChanged: false };
      });

    void Promise.allSettled([instPromise, allPromise]).then((results) => {
      if (gen !== this._refreshGeneration) return;
      this._silentRevalidating = false;
      this._readModelsDirty = false;
      this._persistCapabilityState();
      const pluginSync = this.plugin as unknown as {
        _refreshStatusPopoverIfOpen?: () => void;
        _updateStatusBar?: () => void;
      };
      pluginSync._updateStatusBar?.();
      pluginSync._refreshStatusPopoverIfOpen?.();
      const allOutcome = results[1];
      const orphanChanged =
        allOutcome.status === "fulfilled" &&
        Boolean(allOutcome.value?.orphanChanged);
      const changed =
        (!silent && !background) ||
        orphanChanged ||
        fingerprintState(this._capabilityState) !== prevFingerprint;
      if (changed) this._scheduleDisplay();
    });
  }

  /** Open the orphan cleanup modal with the plugin-resolved python runtime
   * (never a hardcoded "python" — the real interpreter may be a venv). */
  private _openOrphanModal(orphans: { key: string; title?: string }[]): void {
    const vp = this._getVaultBasePath();
    if (!vp) return;
    if (!this._isNativeEngineReady()) {
      pfNotify(this, t("next_action_runtime_unavailable"));
      return;
    }
    new PaperForgeOrphanModal(
      this.app,
      orphans as unknown as OrphanItem[],
      vp,
      null
    ).open();
  }

  /** #85: Build and copy privacy-safe Support Diagnostic (#257 extended). */
  _buildAndCopyDiagnostic(fallbackHost?: HTMLElement | null): void {
    const pluginVersion = this.plugin.manifest?.version ?? "unknown";
    const modules = collectDiagnosticModules(
      this._capabilityState ?? {},
      this._lastKnownState
    );
    // Allowlist projection: raw setup reason text and stage breadcrumbs stay
    // in memory only — the public report carries category + timestamp.
    const failure = this._lastSetupFailure;
    const diag: DiagnosticInput = {
      pluginVersion,
      modules,
      environment: {
        managedRuntime: null,
        runtimeVersion: this._isNativeEngineReady()
          ? (this._kernelStateCache?.engine_capabilities?.daemon?.version ??
            null)
          : null,
        pythonSetting: null,
      },
      lastSetupFailure: failure
        ? { category: failure.category, at: failure.at }
        : null,
    };
    const text = buildSupportDiagnostic(diag);
    let fallbackBox: HTMLElement | null = null;
    const showFallback = (body: string) => {
      fallbackBox?.remove();
      const host =
        fallbackHost ??
        this.containerEl?.querySelector(
          '[data-pf-testid="help-support-section"] .pf-help-section-body'
        ) ??
        this.containerEl?.querySelector(".pf-module-body") ??
        this.containerEl;
      if (!host) return;
      fallbackBox = host.createDiv({
        cls: "pf-diagnostic-fallback",
        attr: { "data-pf-testid": "diagnostic-copy-fallback" },
      });
      fallbackBox.createEl("p", {
        cls: "pf-status-err",
        attr: { role: "alert" },
        text: t("support_diagnostic_copy_failed"),
      });
      fallbackBox.createEl("label", {
        cls: "pf-diagnostic-fallback-label",
        text: t("support_diagnostic_manual_copy_label"),
        attr: { for: "pf-diagnostic-fallback-text" },
      });
      const ta = fallbackBox.createEl("textarea", {
        cls: "pf-diagnostic-fallback-text",
        attr: {
          id: "pf-diagnostic-fallback-text",
          readonly: "true",
          rows: "8",
          "aria-label": t("support_diagnostic_manual_copy_label"),
        },
      }) as HTMLTextAreaElement;
      ta.value = body;
      ta.focus();
      ta.select();
    };
    copySupportDiagnostic(
      text,
      () => {
        fallbackBox?.remove();
        fallbackBox = null;
        pfNotify(this, t("support_diagnostic_copied"), 3000);
      },
      showFallback
    );
  }

  /** #85/#15: Persist navigation destination/module only — and only a
   *  destination the restore path accepts (one shared whitelist). A
   *  module detail without a known module degrades to the overview rather
   *  than saving a page restore cannot reproduce. */
  _persistNavMemory(): void {
    let destination = this.activeTab;
    let module: string | undefined;
    if (destination === "module-detail") {
      if (CC_NAV_MODULES.includes(this._selectedDetailModule)) {
        module = this._selectedDetailModule;
      } else {
        destination = "overview";
      }
    }
    if (!CC_NAV_DESTINATIONS.includes(destination)) return;
    this._navMemory = module ? { destination, module } : { destination };
    this.plugin.settings._navMemory = { ...this._navMemory };
    this.plugin.saveSettings();
  }

  /** #85: Restore navigation, never restore drafts/scroll/focus/disclosure. */
  // ═══════════════════════════════════════════════════════════════
  // #87: Setup Journey — 4-stage first-use wizard
  // ═══════════════════════════════════════════════════════════════

  private _detectAndIsolateFolderCollision(vaultPath: string): void {
    if (!vaultPath || this._detectedFolderCollisionMsg !== null) return;
    const s = this.plugin.settings;
    // Skip if user already explicitly configured paths or vault already has paperforge.json
    if (
      s.literature_dir?.trim() ||
      fs.existsSync(path.join(vaultPath, "paperforge.json"))
    ) {
      this._detectedFolderCollisionMsg = "";
      return;
    }
    const collided: string[] = [];
    for (const folder of ["Literature", "Resources", "Bases"]) {
      const full = path.join(vaultPath, folder);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
          if (typeof fs.opendirSync === "function") {
            const dir = fs.opendirSync(full);
            try {
              if (dir.readSync() !== null) {
                collided.push(folder);
              }
            } finally {
              dir.closeSync();
            }
          } else if (fs.readdirSync(full).length > 0) {
            collided.push(folder);
          }
        }
      } catch {
        // Ignore stat issues
      }
    }
    if (collided.length > 0) {
      s.system_dir = ".paperforge";
      s.literature_dir = "PaperForge/Literature";
      s.resources_dir = "PaperForge/Resources";
      s.base_dir = "PaperForge/Bases";
      this._detectedFolderCollisionMsg =
        getActiveLang(this.app) === "zh"
          ? `检测到库内已存在原有 ${collided.join(" / ")} 文件夹：已自动为你改为存入 PaperForge/ 隔离目录，绝不会混入你的个人笔记。`
          : `Detected existing ${collided.join(" / ")} folder(s): isolated PaperForge notes inside PaperForge/ so your existing files stay untouched.`;
      void this.plugin.saveSettings();
    } else {
      this._detectedFolderCollisionMsg = "";
    }
  }

  _renderSetupJourney(containerEl: HTMLElement): void {
    if (this.plugin.settings._setup_journey_started !== true) {
      this.plugin.settings._setup_journey_started = true;
      this.plugin.saveSettings();
    }
    const vaultPath = this._getVaultBasePath();
    if (vaultPath) {
      this._detectAndIsolateFolderCollision(vaultPath);
    }

    const wrapper = containerEl.createDiv({ cls: "pf-setup-journey" });
    const isZh = getActiveLang(this.app) === "zh";

    if (
      process.env.PF_INCLUDE_GALLERY === "0" ||
      (this._setupExpressMode &&
        this._setupStage === 1 &&
        !this._setupReinstallRequested)
    ) {
      this._renderExpressSetup(wrapper, isZh);
      return;
    }

    const topHead = wrapper.createDiv({ cls: "pf-express-header" });
    topHead.createDiv({
      cls: "pf-express-title",
      text: t("setup_welcome"),
      attr: { role: "heading", "aria-level": "2" },
    });
    const backExpress = topHead.createEl("button", {
      cls: "pf-btn pf-btn-ghost",
      text: isZh ? "切回极简一屏配置" : "Back to Express setup",
      attr: { type: "button" },
    });
    backExpress.addEventListener("click", () => {
      this._setupExpressMode = true;
      this._setupStage = 1;
      this.display();
    });
    wrapper.createEl("p", {
      text: t("setup_desc"),
      cls: "pf-setup-desc",
    });

    const stages = [
      t("setup_stage_1"),
      t("setup_stage_2"),
      t("setup_stage_3"),
      t("setup_stage_4"),
    ];
    const progress = wrapper.createDiv({
      cls: "pf-setup-progress",
      attr: { "aria-label": t("setup_progress") },
    });
    stages.forEach((label, i) => {
      const pill = progress.createEl("button", {
        cls:
          "pf-setup-step" +
          (i + 1 === this._setupStage ? " pf-setup-step--active" : "") +
          (i + 1 < this._setupStage ? " pf-setup-step--done" : ""),
        text: String(i + 1) + ". " + label,
        attr: {
          type: "button",
          "aria-current": i + 1 === this._setupStage ? "step" : "false",
        },
      });
      pill.addEventListener("click", () => {
        this._setupStage = i + 1;
        this.display();
      });
    });

    const body = wrapper.createDiv({ cls: "pf-setup-body" });
    if (this._setupStage === 1) this._renderSetupStageFoundation(body);
    else if (this._setupStage === 2) this._renderSetupStageLibrary(body);
    else if (this._setupStage === 3) this._renderSetupStageOptionals(body);
    else this._renderSetupStageReview(body);
  }

  /** Single resolved literature folder path used by collision guard, Ready summary & preview. */
  private _resolveSetupLiteratureDir(): string {
    const raw = (this.plugin.settings.literature_dir || "Literature").trim();
    return (raw || "Literature").replace(/\/+$/, "");
  }

  private _renderZoteroFolderScopeBox(
    parentEl: HTMLElement,
    opts: {
      isZh: boolean;
      totalPapers: number;
      collections: Array<{
        key: string;
        name: string;
        item_count: number;
        top_level?: boolean;
      }>;
      settings: PaperForgeSettings;
      onScopeChange: () => void;
    }
  ): { boxEl: HTMLElement } {
    const { isZh, totalPapers, collections, settings, onScopeChange } = opts;
    const boxEl = parentEl.createDiv({ cls: "pf-zotero-scope-box" });
    boxEl.dataset.pfTestid = "zotero-folder-scope-box";

    const headRow = boxEl.createDiv({ cls: "pf-zotero-scope-head" });
    const titleRow = headRow.createDiv({ cls: "pf-zotero-scope-title-row" });
    titleRow.createEl("strong", {
      text: isZh
        ? "选择要导入的 Zotero 文件夹"
        : "Choose Zotero Folders to Import",
    });
    const pillEl = titleRow.createEl("span", { cls: "pf-express-pill" });

    const actRow = headRow.createDiv({ cls: "pf-zotero-scope-actions" });
    const selectAllBtn = actRow.createEl("button", {
      cls: "pf-btn pf-btn-secondary",
      text: isZh
        ? "全选已列文件夹（不含未分类）"
        : "Select all listed folders (excludes unfiled)",
      attr: { type: "button", "data-pf-testid": "zotero-scope-select-all" },
    });
    const clearBtn = actRow.createEl("button", {
      cls: "pf-btn pf-btn-ghost",
      text: isZh ? "清空" : "Clear",
      attr: { type: "button", "data-pf-testid": "zotero-scope-clear" },
    });

    const isLarge = totalPapers > 200;
    const warnEl = boxEl.createEl("p", {
      cls: "pf-setup-warn",
      text: isZh
        ? isLarge
          ? `你的 Zotero 共有 ${totalPapers} 篇文献。建议先勾选 1–3 个常用课题文件夹分批导入，体验更流畅；随时可在设置中追加其他文件夹。`
          : `你的 Zotero 共有 ${totalPapers} 篇文献。请先勾选要导入的课题文件夹（或勾选下方「导入整个 Zotero 文库」），随时可在设置中增减。`
        : isLarge
          ? `Your Zotero library has ${totalPapers} papers. Starting with 1–3 active folders is faster and safer; you can add more anytime in Settings.`
          : `Your Zotero library has ${totalPapers} papers. Choose which folders to import below (or check "Import entire library"); you can change this anytime in Settings.`,
    });

    const colGrid = boxEl.createDiv({ cls: "pf-zotero-col-grid" });
    const colInputs: Array<{ key: string; cb: HTMLInputElement }> = [];
    for (const col of collections) {
      const label = colGrid.createEl("label", { cls: "pf-zotero-col-item" });
      const cb = label.createEl("input", {
        attr: { type: "checkbox" },
      }) as HTMLInputElement;
      colInputs.push({ key: col.key, cb });
      label.createSpan({ text: col.name });
      label.createEl("span", {
        cls: "pf-zotero-col-cnt",
        text: `${col.item_count}`,
      });
    }

    const allLabel = boxEl.createEl("label", {
      cls: "pf-zotero-scope-all-toggle",
    });
    const allCb = allLabel.createEl("input", {
      attr: { type: "checkbox", "data-pf-testid": "zotero-scope-import-all" },
    }) as HTMLInputElement;
    allLabel.createSpan({
      text: isZh
        ? `导入整个 Zotero 文库（含未归类条目${totalPapers > 0 ? `，共 ${totalPapers} 篇` : ""}）`
        : `Import entire Zotero library (including unfiled items${totalPapers > 0 ? `, ${totalPapers} total` : ""})`,
    });

    const syncUi = () => {
      const sc = evaluateZoteroImportScope({
        totalPapers,
        collections,
        selected: settings.zotero_selected_collections,
        collectionsKnown: this._zoteroCollectionsKnown(),
      });
      const pickedSet = new Set(sc.selectedKeys);
      for (const item of colInputs) {
        item.cb.checked = pickedSet.has(item.key);
        item.cb.disabled = sc.explicitAll;
      }
      allCb.checked = sc.explicitAll;
      boxEl.classList.toggle("is-attention", sc.requiresFolderChoice);
      warnEl.style.display = sc.requiresFolderChoice ? "" : "none";

      if (sc.explicitAll) {
        pillEl.className = "pf-express-pill is-ok";
        pillEl.textContent = isZh
          ? `全部文库 · 共 ${sc.estimatedPapers} 篇`
          : `All · ${sc.estimatedPapers}`;
      } else if (sc.selectedKeys.length > 0) {
        pillEl.className = "pf-express-pill is-ok";
        pillEl.textContent = isZh
          ? `已选 ${sc.selectedKeys.length} 个文件夹 · 约 ${sc.estimatedPapers} 篇`
          : `${sc.selectedKeys.length} folders · ~${sc.estimatedPapers}`;
      } else if (sc.requiresFolderChoice) {
        pillEl.className = "pf-express-pill is-warn";
        pillEl.textContent = isZh ? "请勾选文件夹" : "Pick folders";
      } else {
        pillEl.className = "pf-express-pill is-ok";
        pillEl.textContent = isZh
          ? `全部文库 · 共 ${sc.estimatedPapers} 篇`
          : `All · ${sc.estimatedPapers}`;
      }
    };

    const commitSelection = (next: string[]) => {
      settings.zotero_selected_collections =
        normalizeZoteroScopeSelection(next);
      this._libraryConfigDraftDirty = true;
      void this.plugin.saveSettings();
      syncUi();
      onScopeChange();
    };

    for (const item of colInputs) {
      item.cb.addEventListener("change", () => {
        const cur = new Set(
          Array.isArray(settings.zotero_selected_collections)
            ? settings.zotero_selected_collections.filter((k) => k !== "*")
            : []
        );
        if (item.cb.checked) cur.add(item.key);
        else cur.delete(item.key);
        commitSelection(Array.from(cur));
      });
    }

    allCb.addEventListener("change", () => {
      commitSelection(allCb.checked ? ["*"] : []);
    });

    selectAllBtn.addEventListener("click", () => {
      commitSelection(collections.map((c) => c.key));
    });

    clearBtn.addEventListener("click", () => {
      commitSelection([]);
    });

    syncUi();
    return { boxEl };
  }

  /** Express 1-page beginner flow inspired by Linear / Cherry Studio / VS Code Walkthrough. */
  private _renderExpressSetup(wrapper: HTMLElement, isZh: boolean): void {
    this._refreshRuntimeStatus();
    this._maybeAutoDetectZotero();
    this._renderConfigMigrationBanner(wrapper);
    if (!this._kernelStateCache && !this._expressKernelProbed) {
      this._expressKernelProbed = true;
      const kCli = this._tryGetClient();
      if (kCli && typeof kCli.kernelState === "function") {
        void kCli
          .kernelState()
          .then((next) => {
            if (!next) return;
            this._kernelStateCache = next;
            if (next.engine_capabilities?.daemon?.available === true) {
              this.refreshIfOpen();
            }
          })
          .catch(() => undefined);
      }
    }

    const settings = this.plugin.settings;
    const runtime = this._runtimeStatus;
    const nativeKernelReady = this._isNativeEngineReady();
    const rtReady = nativeKernelReady || runtime?.runtime_ready === true;

    const zoteroDir = (settings.zotero_data_dir || "").trim();
    const zoteroReady =
      Boolean(this._zoteroDetectData?.found) ||
      Boolean(zoteroDir && fs.existsSync(zoteroDir));
    const getAiConfiguredCount = () =>
      (settings._paddleocr_configured ? 1 : 0) +
      (settings._vector_db_configured ? 1 : 0) +
      (settings._easyscholar_configured ? 1 : 0);

    /** Shared helper: password input + crisp Show/Hide Eye toggle. */
    const appendSecretInput = (
      parent: HTMLElement,
      placeholder: string,
      testIdPrefix: string
    ): HTMLInputElement => {
      const wrap = parent.createDiv({ cls: "pf-secret-field-wrap" });
      const input = wrap.createEl("input", {
        cls: "pf-setup-input",
        attr: {
          type: "password",
          autocomplete: "off",
          placeholder,
          "data-pf-testid": `${testIdPrefix}-input`,
        },
      }) as HTMLInputElement;
      const eyeBtn = wrap.createEl("button", {
        cls: "pf-secret-eye-btn",
        attr: {
          type: "button",
          "aria-label": isZh ? "显示或隐藏密钥" : "Show or hide API key",
          "data-pf-testid": `${testIdPrefix}-eye`,
        },
      });
      setPfIcon(eyeBtn, "eye", 13);
      eyeBtn.addEventListener("click", () => {
        const nextType = input.type === "password" ? "text" : "password";
        input.type = nextType;
        eyeBtn.setAttribute(
          "aria-pressed",
          nextType === "text" ? "true" : "false"
        );
      });
      return input;
    };

    const head = wrapper.createDiv({ cls: "pf-express-header" });
    const headCopy = head.createDiv({ cls: "pf-express-header-copy" });
    const brandRow = headCopy.createDiv({ cls: "pf-express-brand-row" });
    brandRow.createSpan({ cls: "pf-set-brand-name", text: "PaperForge" });
    brandRow.createSpan({
      cls: "pf-set-brand-ver",
      text: `v${this.plugin?.manifest?.version ?? "1.0.0"}`,
    });
    headCopy.createDiv({
      cls: "pf-express-title",
      text: isZh ? "快速连接 Zotero 文献库" : "Connect Your Zotero Library",
      attr: { role: "heading", "aria-level": "2" },
    });
    headCopy.createEl("p", {
      cls: "pf-setup-desc",
      text: isZh
        ? "只读访问原库，绝不修改 Zotero；选择集合后即可浏览文献总表并批注 PDF。"
        : "Read-only on Zotero — never modified. Pick collections to browse the table and annotate PDFs.",
    });
    if (process.env.PF_INCLUDE_GALLERY !== "0") {
      const switchStep = head.createEl("button", {
        cls: "pf-btn pf-btn-ghost",
        text: isZh ? "分步详情" : "Step-by-step",
        attr: { type: "button", "data-pf-testid": "express-to-step-btn" },
      });
      switchStep.addEventListener("click", () => {
        this._setupExpressMode = false;
        this.display();
      });
    }

    // ── Section A: 10-Second Capability Map (Immediate Free vs Unlock When Needed) ──
    const capMap = wrapper.createDiv({
      cls: "pf-setup-cap-map",
      attr: { "data-pf-testid": "setup-capability-map" },
    });
    const capCards: Array<{
      icon: "database" | "book-open" | "file-text" | "sparkles";
      title: string;
      badge: string;
      free: boolean;
      desc: string;
    }> = [
      {
        icon: "database",
        title: isZh ? "文献管理与元数据检索" : "Library Sync & Metadata Search",
        badge: isZh ? "免费功能" : "Free feature",
        free: true,
        desc: isZh
          ? "只读同步 Zotero 文献总表，按专题、年份与期刊指标随时筛选。"
          : "Read-only Zotero sync with topics, years, and journal metrics.",
      },
      {
        icon: "book-open",
        title: isZh ? "内置 PDF 阅读与批注" : "Built-in PDF Reader & Notes",
        badge: isZh ? "免费功能" : "Free feature",
        free: true,
        desc: isZh
          ? "直接在 Obsidian 打开 PDF 与主笔记分屏阅读，高亮批注自动同步。"
          : "Read PDFs side-by-side with main notes; highlights sync automatically.",
      },
      {
        icon: "file-text",
        title: isZh ? "文献解析服务 (OCR)" : "Document Parsing (OCR)",
        badge: isZh ? "按需配置" : "Optional",
        free: false,
        desc: isZh
          ? "将 PDF 转为结构化章节与图表资产，每篇论文通常只需解析一次。"
          : "Turn PDFs into structured sections & figures (typically parsed once per paper).",
      },
      {
        icon: "sparkles",
        title: isZh
          ? "语义检索服务 (Embedding)"
          : "Semantic Retrieval (Embedding)",
        badge: isZh ? "按需配置" : "Optional",
        free: false,
        desc: isZh
          ? "建立全文与图表语义关联，支持云端模型服务商或本地 Ollama。"
          : "Semantic search & cross-paper links via cloud provider or local Ollama.",
      },
    ];
    for (const item of capCards) {
      const card = capMap.createDiv({ cls: "pf-setup-cap-card" });
      const topRow = card.createDiv({ cls: "pf-setup-cap-head" });
      const iconHost = topRow.createEl("span", { cls: "pf-setup-cap-icon" });
      setPfIcon(iconHost, item.icon, 13);
      topRow.createEl("span", {
        cls: "pf-setup-cap-title",
        text: item.title,
      });
      topRow.createEl("span", {
        cls: `pf-setup-cap-pill ${item.free ? "is-free" : "is-later"}`,
        text: item.badge,
      });
      card.createEl("p", {
        cls: "pf-setup-cap-desc",
        text: item.desc,
      });
    }
    wrapper.createDiv({
      cls: "pf-setup-byok-note",
      text: t("setup_byok_notice"),
    });

    // ── Section B: Card 1 — 唯一需要确认的事：连接你的 Zotero ──
    const c1 = wrapper.createDiv({
      cls: "pf-express-card pf-express-primary-card",
    });
    const c1Head = c1.createDiv({ cls: "pf-express-card-head" });
    c1Head.createEl("span", { cls: "pf-express-num", text: "1" });
    c1Head.createEl("strong", {
      text: isZh
        ? "确认你的 Zotero 文献库（无需装插件）"
        : "Confirm Your Zotero Library (Zero plugins)",
    });
    c1Head.createEl("span", {
      cls: "pf-express-trust-chip",
      text: isZh ? "只读访问 · 不改原库" : "Read-only · Safe",
    });
    c1Head.createEl("span", {
      cls: `pf-express-pill ${zoteroReady ? "is-ok" : "is-warn"}`,
      text: this._zoteroDetectData?.found
        ? isZh
          ? `✓ 已找到 ${this._zoteroDetectData.total_papers} 篇`
          : `✓ ${this._zoteroDetectData.total_papers} papers`
        : zoteroReady
          ? isZh
            ? "✓ 目录已定位"
            : "✓ Folder ready"
          : this._zoteroDetectBusy
            ? isZh
              ? "自动扫描中…"
              : "Scanning…"
            : isZh
              ? "请选择目录"
              : "Pick folder",
    });

    if (this._detectedFolderCollisionMsg) {
      c1.createEl("p", {
        cls: "pf-setup-ok pf-collision-guard-banner",
        text: isZh
          ? `已开启目录防冲突保护：${this._detectedFolderCollisionMsg}`
          : this._detectedFolderCollisionMsg,
      });
    }

    const curMode =
      settings.domain_mode === "unified" ? "unified" : "per_collection";
    const litTargetDir = this._resolveSetupLiteratureDir();
    const paperCnt = this._zoteroDetectData?.total_papers ?? 0;
    const allCols = this._zoteroDetectData?.collections ?? [];
    const topCols = allCols.filter((c) => c.top_level !== false);
    const listCols = topCols.length > 0 ? topCols : allCols;
    const summaryEl = c1.createEl("div", {
      cls: "pf-express-default-summary",
    });
    const computeScope = (): ZoteroScopeEvaluation =>
      evaluateZoteroImportScope({
        totalPapers: paperCnt,
        collections: listCols,
        selected: settings.zotero_selected_collections,
        collectionsKnown: this._zoteroCollectionsKnown(),
      });

    let footerSummaryEl: HTMLElement | null = null;
    let primaryBtnEl: HTMLElement | null = null;
    let rustReadyTextEl: HTMLElement | null = null;
    let ctaBusy = false;
    let expressRuntimeInProgress = false;
    let daemonUpdating = false;
    let rtChecking = false;
    let isImporting = false;
    let rtStepTag = "";
    let syncStepTag = "";

    const formatScopeCtaLabel = (sc: ZoteroScopeEvaluation): string => {
      if (sc.requiresFolderChoice) {
        if (!sc.collectionsKnown) {
          return isZh
            ? "先确认要导入的文件夹（检测未完成）"
            : "Confirm folders to import first (detection pending)";
        }
        return isZh ? "先勾选要导入的文件夹" : "Select folders to import first";
      }
      const scopeNoun =
        sc.selectedKeys.length > 0
          ? sc.retainedUnknownKeys.length > 0
            ? isZh
              ? `已选 ${sc.selectedKeys.length} 个文件夹（篇数待检测确认）`
              : `${sc.selectedKeys.length} Folders (count pending detection)`
            : isZh
              ? `已选 ${sc.selectedKeys.length} 个文件夹（约 ${sc.estimatedPapers} 篇）`
              : `${sc.selectedKeys.length} Folders (~${sc.estimatedPapers})`
          : sc.estimatedPapers > 0
            ? isZh
              ? ` ${sc.estimatedPapers} 篇文献`
              : ` ${sc.estimatedPapers} Papers`
            : isZh
              ? "文献"
              : " Papers";
      if (!rtReady) {
        return isZh
          ? `安装引擎并导入${scopeNoun}`
          : `Install Engine & Import${scopeNoun}`;
      }
      if (nativeKernelReady) {
        return isZh
          ? `立即导入${sc.selectedKeys.length > 0 ? `已选 ${sc.selectedKeys.length} 个集合` : scopeNoun}`
          : `Import${sc.selectedKeys.length > 0 ? ` ${sc.selectedKeys.length} Collections` : scopeNoun}`;
      }
      return isZh
        ? `立即导入${scopeNoun}并开始使用`
        : `Import${scopeNoun} & Start`;
    };

    const updateReadySummary = () => {
      const targetDir = this._resolveSetupLiteratureDir();
      const activeMode =
        settings.domain_mode === "unified" ? "unified" : "per_collection";
      const sc = computeScope();
      if (!zoteroReady) {
        summaryEl.textContent = isZh
          ? `未自动找到 Zotero 默认目录，请在下方选择或粘贴你的 Zotero 数据目录（导入后将写入 Vault 的 ${targetDir}/）。`
          : `Zotero default folder was not detected automatically. Browse or paste your Zotero directory below (notes will be created in ${targetDir}/).`;
      } else if (sc.requiresFolderChoice && !sc.collectionsKnown) {
        summaryEl.textContent =
          (this._zoteroDetectBusy
            ? isZh
              ? `正在检测 Zotero 文件夹列表…检测完成前不会自动导入全库，可稍候在此勾选导入范围（将写入 ${targetDir}/）。`
              : `Detecting Zotero folders… Nothing will be imported until detection finishes and you choose a scope (notes go to ${targetDir}/).`
            : isZh
              ? `尚未确认 Zotero 文件夹列表，检测完成后请在此勾选导入范围（或导入整个文库），将写入 ${targetDir}/。`
              : `Zotero folders are not confirmed yet. After detection finishes, select a scope here (or the entire library); notes go to ${targetDir}/.`) +
          this._retainedZoteroScopeNote(isZh);
      } else if (sc.requiresFolderChoice) {
        summaryEl.textContent = isZh
          ? sc.isLargeLibrary
            ? `✓ 已读取 Zotero（共 ${sc.estimatedPapers} 篇）。文库较大，请在下方勾选需要导入的课题文件夹（建议先选 1–3 个），将写入 ${targetDir}/。`
            : `✓ 已读取 Zotero（共 ${sc.estimatedPapers} 篇）。请在下方勾选需要导入的课题文件夹（或勾选导入整个文库），将写入 ${targetDir}/。`
          : sc.isLargeLibrary
            ? `✓ Detected Zotero (${sc.estimatedPapers} papers). Large library: pick the specific folders below to import into ${targetDir}/.`
            : `✓ Detected Zotero (${sc.estimatedPapers} papers). Pick the folders below (or choose entire library) to import into ${targetDir}/.`;
      } else {
        const countStr =
          sc.selectedKeys.length > 0
            ? sc.retainedUnknownKeys.length > 0
              ? isZh
                ? `已选 ${sc.selectedKeys.length} 个文件夹（检测未完成，篇数待确认）`
                : `${sc.selectedKeys.length} selected folders (detection pending, count unconfirmed)`
              : isZh
                ? `已选 ${sc.selectedKeys.length} 个文件夹 · 约 ${sc.estimatedPapers} 篇`
                : `${sc.selectedKeys.length} selected folders · ~${sc.estimatedPapers}`
            : sc.estimatedPapers > 0
              ? ` ${sc.estimatedPapers} 篇`
              : "";
        summaryEl.textContent = isZh
          ? `✓ 已自动就绪：只读读取 Zotero 原库，并在 Vault 的 ${targetDir}/ 目录生成${countStr}文献笔记（${activeMode === "unified" ? "全部统一放进目录并在总表筛选" : "按 Zotero 顶级文件夹分专题归类"}）。`
          : `✓ Ready: reads your Zotero DB read-only and creates${countStr ? ` ${countStr}` : ""} notes inside ${targetDir}/ (${activeMode === "unified" ? "unified folder + Base filters" : "grouped by your top Zotero folders"}).`;
      }
      if (rustReadyTextEl) {
        if (!zoteroReady) {
          rustReadyTextEl.textContent = isZh
            ? "本地引擎已就绪，请先在下方确认 Zotero 数据目录"
            : "Local engine ready — confirm your Zotero data directory below";
        } else if (ctaBusy) {
          rustReadyTextEl.textContent = isZh
            ? "本地引擎已就绪，正在准备…"
            : "Local engine ready — preparing…";
        } else if (sc.requiresFolderChoice) {
          rustReadyTextEl.textContent = isZh
            ? "本地引擎已就绪，请先勾选要导入的 Zotero 集合"
            : "Local engine ready — select Zotero collections to import";
        } else {
          rustReadyTextEl.textContent = isZh
            ? "本地引擎已就绪，点击右下角立即导入文献"
            : "Local engine ready — click below to import your library";
        }
      }
      if (footerSummaryEl) {
        if (!zoteroReady) {
          footerSummaryEl.textContent = isZh
            ? "先在上一步确认 Zotero 目录即可开始导入"
            : "Confirm your Zotero folder above to start importing";
        } else if (sc.requiresFolderChoice) {
          footerSummaryEl.textContent = isZh
            ? `请先勾选要导入的 Zotero 文件夹 → ${targetDir}/`
            : `Select folders to import → ${targetDir}/`;
        } else {
          const tail =
            sc.selectedKeys.length > 0
              ? sc.retainedUnknownKeys.length > 0
                ? isZh
                  ? `已选 ${sc.selectedKeys.length} 个文件夹（篇数待检测确认）`
                  : `${sc.selectedKeys.length} folders (count pending detection)`
                : isZh
                  ? `已选 ${sc.selectedKeys.length} 个文件夹（约 ${sc.estimatedPapers} 篇）`
                  : `${sc.selectedKeys.length} folders (~${sc.estimatedPapers} papers)`
              : sc.estimatedPapers > 0
                ? isZh
                  ? `全部 ${sc.estimatedPapers} 篇文献`
                  : `all ${sc.estimatedPapers} papers`
                : isZh
                  ? "文献"
                  : "papers";
          footerSummaryEl.textContent = isZh
            ? `只读导入${tail} → ${targetDir}/ · 免费功能立即生效`
            : `Read-only import (${tail}) → ${targetDir}/ · Free features ready right away`;
        }
      }
      if (primaryBtnEl) {
        const ctaMuted = ctaBusy || !zoteroReady || sc.requiresFolderChoice;
        primaryBtnEl.classList.toggle("mod-cta", !ctaMuted);
        primaryBtnEl.classList.toggle("is-muted-cta", ctaMuted);
        (primaryBtnEl as HTMLButtonElement).disabled = ctaBusy || !zoteroReady;
        if (
          !daemonUpdating &&
          !rtChecking &&
          !expressRuntimeInProgress &&
          !isImporting
        ) {
          primaryBtnEl.textContent = formatScopeCtaLabel(sc);
        }
      }
    };
    updateReadySummary();

    let scopeBoxEl: HTMLElement | null = null;
    let redrawPreviewRef: (() => void) | null = null;
    if (zoteroReady && listCols.length > 0) {
      const picker = this._renderZoteroFolderScopeBox(c1, {
        isZh,
        totalPapers: paperCnt,
        collections: listCols,
        settings,
        onScopeChange: () => {
          updateReadySummary();
          redrawPreviewRef?.();
        },
      });
      scopeBoxEl = picker.boxEl;
    } else if (!this._zoteroDetectBusy) {
      const retryWrap = c1.createDiv({ cls: "pf-lib-detect-empty-row" });
      retryWrap.createEl("span", {
        cls: this._zoteroDetectError
          ? "pf-setup-warn"
          : "setting-item-description",
        text:
          (this._zoteroDetectError
            ? t("library_folders_detect_error").replace(
                "{err}",
                this._zoteroDetectError
              )
            : t("settings_zotero_sync_all_hint")) +
          this._retainedZoteroScopeNote(isZh),
      });
      retryWrap
        .createEl("button", {
          cls: "pf-btn pf-btn-secondary",
          text: t("library_folders_retry"),
          attr: { type: "button", "data-pf-testid": "zotero-detect-retry-btn" },
        })
        .addEventListener("click", () => {
          this._maybeAutoDetectZotero(true);
          this.display();
        });
    }

    // Seamless Engine Auto-Pipeline notice/progress inside Card 1
    daemonUpdating = Boolean(this.plugin?.isDaemonUpdating?.());
    const liveRuntime = this.plugin?.getLiveTaskSummary?.("runtime") ?? null;
    const liveSync = this.plugin?.getLiveTaskSummary?.("sync") ?? null;
    expressRuntimeInProgress =
      !rtReady &&
      (this._nativeEngineDownloading ||
        Boolean(this.plugin?.isRuntimeUpdating?.()));
    rtChecking =
      !rtReady &&
      !this._runtimeStatusError &&
      !daemonUpdating &&
      !expressRuntimeInProgress &&
      this._runtimeStatusLoading;
    isImporting =
      this._setupOperation === "running" &&
      !expressRuntimeInProgress &&
      !daemonUpdating;
    ctaBusy =
      daemonUpdating || rtChecking || expressRuntimeInProgress || isImporting;

    if (daemonUpdating) {
      const pipeBox = c1.createDiv({ cls: "pf-express-pipeline-box" });
      pipeBox.createDiv({
        cls: "pf-express-pipeline-steps",
        text: isZh
          ? "正在切换至新版后台服务组件 → 完成后自动继续安装引擎与导入…"
          : "Updating local background service → Engine & import will resume automatically…",
      });
      const bar = pipeBox.createDiv({ cls: "pf-runtime-stage-bar" });
      const fill = bar.createDiv({ cls: "pf-runtime-stage-fill" });
      fill.classList.add("is-indeterminate");
    } else if (!rtReady) {
      if (expressRuntimeInProgress) {
        const prog = liveRuntime?.phaseText || "";
        const elapsedText =
          liveRuntime?.startedAt && liveRuntime.startedAt > 0
            ? ` · ${Math.max(1, Math.floor((Date.now() - liveRuntime.startedAt) / 1000))}s`
            : "";
        let pct = 35;
        if (liveRuntime && liveRuntime.total > 0 && liveRuntime.current > 0) {
          pct = Math.max(
            10,
            Math.min(
              100,
              Math.round((liveRuntime.current / liveRuntime.total) * 100)
            )
          );
        }
        const pipeBox = c1.createDiv({ cls: "pf-express-pipeline-box" });
        pipeBox.createDiv({
          cls: "pf-express-pipeline-steps",
          text: isZh
            ? `正在准备 PaperForge 本地计算引擎 (${prog || "进行中…"}${elapsedText})`
            : `Preparing PaperForge native compute engine (${prog || "working…"}${elapsedText})`,
        });
        const bar = pipeBox.createDiv({ cls: "pf-runtime-stage-bar" });
        const fill = bar.createDiv({ cls: "pf-runtime-stage-fill" });
        fill.style.width = `${pct}%`;
      } else {
        c1.createEl("p", {
          cls: "pf-express-card-sub",
          text: isZh
            ? "提示：点击右下角按钮会先全自动准备 PaperForge 本地引擎（约 20 秒，无需手动配置），就绪后自动开始导入文献。"
            : "Note: Clicking the button below first prepares the PaperForge local engine (~20s, zero manual setup), then automatically imports your library.",
        });
      }
    } else if (nativeKernelReady && !isImporting) {
      const strip = c1.createDiv({
        cls: "pf-express-rust-ready",
        attr: { "data-pf-testid": "express-rust-ready" },
      });
      strip.createSpan({ cls: "pf-set-dot is-ok" });
      rustReadyTextEl = strip.createSpan({
        text: isZh
          ? "本地引擎已就绪，点击右下角立即导入文献"
          : "Local engine ready — click below to import your library",
      });
    } else if (isImporting) {
      const syncLabel =
        liveSync?.phaseText ||
        (this._setupPhase === "configuring"
          ? isZh
            ? "正在写入文献库配置…"
            : "Writing library configuration…"
          : t("setup_library_syncing"));
      const syncElapsed =
        liveSync?.startedAt && liveSync.startedAt > 0
          ? ` · ${Math.max(1, Math.floor((Date.now() - liveSync.startedAt) / 1000))}s`
          : "";
      const syncPct =
        liveSync && liveSync.total > 0 && liveSync.current > 0
          ? Math.max(
              10,
              Math.min(
                100,
                Math.round((liveSync.current / liveSync.total) * 100)
              )
            )
          : 25;
      const pipeBox = c1.createDiv({ cls: "pf-express-pipeline-box" });
      pipeBox.createDiv({
        cls: "pf-express-pipeline-steps",
        text: isZh
          ? `✓ 计算引擎已就绪  →  正在导入 Zotero 文献 (${syncLabel}${syncElapsed})`
          : `✓ Compute engine ready  →  Importing Zotero (${syncLabel}${syncElapsed})`,
      });
      const bar = pipeBox.createDiv({ cls: "pf-runtime-stage-bar" });
      const fill = bar.createDiv({ cls: "pf-runtime-stage-fill" });
      fill.style.width = `${syncPct}%`;
    }

    // Collapsed Smart Defaults (open automatically only if Zotero not found yet)
    const customizeDet = c1.createEl("details", {
      cls: "pf-express-customize-details",
    });
    if (!zoteroReady) {
      customizeDet.open = true;
    }
    customizeDet.createEl("summary", {
      text: isZh
        ? "调整 Zotero 位置或 Vault 写入目录"
        : "Customize Zotero path or output folder",
      attr: { "data-pf-testid": "express-customize-toggle" },
    });
    const customBody = customizeDet.createDiv({
      cls: "pf-express-customize-body",
    });

    const zotRow = customBody.createDiv({ cls: "pf-setup-path-row" });
    const zotInput = zotRow.createEl("input", {
      cls: "pf-setup-input",
      attr: {
        type: "text",
        placeholder: isZh
          ? "自动扫描 Zotero 数据目录…"
          : "Zotero data directory…",
        "data-pf-testid": "express-zotero-input",
      },
    }) as HTMLInputElement;
    zotInput.value =
      settings.zotero_data_dir ||
      (this._zoteroDetectData?.found
        ? this._zoteroDetectData.zotero_dir || ""
        : "");
    const applyZot = (dir: string) => {
      this._libraryConfigDraftDirty = true;
      settings.zotero_data_dir = dir.trim();
      settings.zotero_source_mode = "sqlite";
      zotInput.value = settings.zotero_data_dir;
      void this.plugin.saveSettings();
      this._maybeAutoDetectZotero(true);
      this.display();
    };
    zotInput.addEventListener("change", () => applyZot(zotInput.value));
    const rescanBtn = zotRow.createEl("button", {
      cls: "pf-btn pf-btn-secondary",
      text: isZh ? "重新扫描" : "Re-scan",
      attr: { type: "button", "data-pf-testid": "express-zotero-rescan" },
    });
    rescanBtn.addEventListener("click", () =>
      this._maybeAutoDetectZotero(true)
    );
    const browseBtn = zotRow.createEl("button", {
      cls: "pf-btn pf-btn-secondary",
      text: t("setup_zotero_browse"),
      attr: { type: "button" },
    });
    browseBtn.addEventListener("click", () => {
      void this._pickFolderPath(customBody).then((picked) => {
        if (picked) applyZot(picked);
      });
    });

    const targetDirRow = customBody.createDiv({ cls: "pf-setup-path-row" });
    const targetDirIn = targetDirRow.createEl("input", {
      cls: "pf-setup-input",
      attr: {
        type: "text",
        placeholder: isZh
          ? "Obsidian 写入目录（如 PaperForge/Literature）"
          : "Vault output folder (e.g. PaperForge/Literature)",
        "data-pf-testid": "express-lit-dir-input",
      },
    }) as HTMLInputElement;
    targetDirIn.value = litTargetDir;

    const previewHost = customBody.createDiv();
    const redrawPreview = () => {
      const sc = computeScope();
      const pickedCols =
        sc.selectedKeys.length > 0
          ? listCols.filter((c) => sc.selectedKeys.includes(c.key))
          : listCols;
      renderDomainModePreview(previewHost, {
        domainMode:
          settings.domain_mode === "unified" ? "unified" : "per_collection",
        collections: pickedCols,
        litDir: this._resolveSetupLiteratureDir(),
        isZh,
      });
      updateReadySummary();
    };
    redrawPreviewRef = redrawPreview;
    targetDirIn.addEventListener("change", () => {
      const cleaned =
        targetDirIn.value.trim().replace(/^\/+|\/+$/g, "") || "Literature";
      settings.literature_dir = cleaned;
      targetDirIn.value = cleaned;
      void this.plugin.saveSettings();
      redrawPreview();
    });

    const modeGrid = customBody.createDiv({ cls: "pf-mode-choice-grid" });
    const modeCardEls: HTMLButtonElement[] = [];
    for (const opt of [
      {
        id: "per_collection" as const,
        title: isZh
          ? "按 Zotero 顶级文件夹分专题（推荐）"
          : "Group by Zotero Folders (Recommended)",
        desc: isZh
          ? "文件夹整洁分类，同时所有文献仍在同一张 Base 总表。"
          : "Neat topic subfolders while keeping one master Base table.",
      },
      {
        id: "unified" as const,
        title: isZh
          ? "全部放一起，只靠总表筛选"
          : "Unified Folder + Base Filter Bar",
        desc: isZh
          ? "所有文献统一放进同一目录，在总表顶部随手筛选。"
          : "All papers in one folder, filtered via the sticky Base bar.",
      },
    ]) {
      const card = modeGrid.createEl("button", {
        cls: `pf-mode-choice-card${curMode === opt.id ? " is-selected" : ""}`,
        attr: { type: "button" },
      });
      modeCardEls.push(card);
      card.createEl("span", { cls: "pf-mode-choice-title", text: opt.title });
      card.createEl("span", { cls: "pf-mode-choice-desc", text: opt.desc });
      card.addEventListener("click", () => {
        settings.domain_mode = opt.id;
        settings.zotero_source_mode = "sqlite";
        for (const el of modeCardEls) el.classList.remove("is-selected");
        card.classList.add("is-selected");
        void this.plugin.saveSettings();
        redrawPreview();
      });
    }
    redrawPreview();

    // ── Section C: Card 2 — 进阶功能（全部可选，以后用到再开） ──
    const c2 = wrapper.createDiv({
      cls: "pf-express-card pf-express-optional-card",
    });
    const c2HeadBtn = c2.createEl("button", {
      cls: "pf-express-ai-head-btn",
      attr: {
        type: "button",
        "aria-expanded": this._setupExpressAiOpen ? "true" : "false",
        "data-pf-testid": "express-ai-toggle",
      },
    });
    const c2Head = c2HeadBtn.createDiv({
      cls: "pf-express-card-head pf-w-full pf-mb-0",
    });
    c2Head.createEl("span", { cls: "pf-express-num", text: "2" });
    c2Head.createEl("strong", {
      text: isZh
        ? "科研计算服务（全部可选 · 按需配置，可跳过）"
        : "Research Compute Services (Optional · Skip anytime)",
    });
    const c2Pill = c2Head.createEl("span", {
      cls: "pf-express-pill is-optional",
    });
    const syncC2Header = () => {
      const cnt = getAiConfiguredCount();
      const open = this._setupExpressAiOpen;
      c2HeadBtn.setAttribute("aria-expanded", open ? "true" : "false");
      c2Pill.className = `pf-express-pill ${cnt > 0 ? "is-ok" : "is-optional"}`;
      c2Pill.textContent = isZh
        ? cnt > 0
          ? `已保存 ${cnt}/3 项凭据`
          : open
            ? "收起"
            : "可选 · 展开配置 ▾"
        : cnt > 0
          ? `${cnt}/3 credentials saved`
          : open
            ? "Collapse"
            : "Optional · Configure ▾";
    };
    syncC2Header();
    c2.createEl("p", {
      cls: "pf-express-card-sub",
      text: isZh
        ? "跳过完全不影响 Zotero 同步、PDF 阅读与批注；需要为论文「建立索引」（结构化目录、图表跳转与语义检索）时再来配置即可。"
        : "Skipping does not affect Zotero sync, PDF reading, or annotations; configure when you want to Index papers for structured outlines and semantic search.",
    });

    const c2BodyHost = c2.createDiv({ cls: "pf-express-c2-body" });
    c2HeadBtn.addEventListener("click", () => {
      this._setupExpressAiOpen = !this._setupExpressAiOpen;
      syncC2Header();
      renderC2Body();
    });

    const renderC2Body = (): void => {
      c2BodyHost.empty();
      if (!this._setupExpressAiOpen) return;
      const tabBar = c2BodyHost.createDiv({
        cls: "pf-express-ai-tabs",
        attr: {
          role: "tablist",
          "aria-label": isZh ? "可选科研计算服务" : "Optional compute services",
          "data-pf-testid": "express-ai-tabs",
        },
      });
      const aiTabDefs: Array<{
        id: "ocr" | "embed" | "easyscholar";
        label: string;
        ok: boolean;
      }> = [
        {
          id: "ocr",
          label: isZh ? "文献解析服务 (OCR)" : "Document Parsing (OCR)",
          ok: Boolean(settings._paddleocr_configured),
        },
        {
          id: "embed",
          label: isZh
            ? "语义检索服务 (Embedding)"
            : "Semantic Retrieval (Embedding)",
          ok: Boolean(settings._vector_db_configured),
        },
        {
          id: "easyscholar",
          label: isZh ? "精确影响因子 (EasyScholar)" : "EasyScholar IF Metrics",
          ok: Boolean(settings._easyscholar_configured),
        },
      ];
      for (const tb of aiTabDefs) {
        const isTabActive = this._setupExpressAiTab === tb.id;
        const b = tabBar.createEl("button", {
          cls: `pf-express-ai-tab${isTabActive ? " is-active" : ""}`,
          text:
            tb.label + (tb.ok ? (isZh ? " · 密钥已保存" : " · Key saved") : ""),
          attr: {
            type: "button",
            role: "tab",
            "aria-selected": String(isTabActive),
            "data-pf-testid": `express-ai-tab-${tb.id}`,
          },
        });
        b.addEventListener("click", () => {
          this._setupExpressAiTab = tb.id;
          renderC2Body();
        });
      }

      const pane = c2BodyHost.createDiv({
        cls: "pf-express-ai-pane",
        attr: { role: "tabpanel" },
      });
      if (this._setupExpressAiTab === "ocr") {
        const lblRow = pane.createDiv({ cls: "pf-express-label-row" });
        lblRow.createEl("strong", {
          text: isZh
            ? "PaddleOCR · 将 PDF 转为结构化章节、图表与全文资产"
            : "PaddleOCR · Structured Markdown & Figure Extraction",
        });
        lblRow.createEl("a", {
          cls: "pf-express-help-link",
          text: isZh ? "获取免费密钥 ↗" : "Get free key ↗",
          attr: {
            href: "https://aistudio.baidu.com/paddleocr/task",
            target: "_blank",
            rel: "noopener noreferrer",
          },
        });
        pane.createDiv({
          cls: "pf-setup-compute-billing",
          text: t("setup_compute_billing_hint"),
        });
        const ocrRow = pane.createDiv({ cls: "pf-secret-input-row" });
        const ocrKeyIn = appendSecretInput(
          ocrRow,
          settings._paddleocr_configured
            ? t("settings_secret_saved_placeholder")
            : t("settings_ocr_key_placeholder"),
          "express-ocr"
        );
        if (this._expressAiDraftKeys.ocr) {
          ocrKeyIn.value = this._expressAiDraftKeys.ocr;
        }
        ocrKeyIn.addEventListener("input", () => {
          this._expressAiDraftKeys.ocr = ocrKeyIn.value;
        });
        const ocrBtn = ocrRow.createEl("button", {
          cls: "pf-btn pf-btn-secondary",
          text: rtReady
            ? isZh
              ? "保存并测通"
              : "Save & Test"
            : isZh
              ? "保存密钥"
              : "Save Key",
          attr: {
            type: "button",
            "data-pf-testid": "express-ocr-save",
            ...(rtReady
              ? {}
              : {
                  title: isZh
                    ? "请先安装并启动本地引擎后再保存密钥"
                    : "Install and start the local engine before saving keys",
                }),
          },
        });
        ocrBtn.disabled = !rtReady;
        const ocrMsg = pane.createEl("span", {
          cls: "pf-test-conn-status",
          attr: { role: "status" },
        });
        ocrBtn.addEventListener("click", () => {
          const val = ocrKeyIn.value.trim();
          if (!val && !rtReady) {
            ocrMsg.textContent = isZh ? "请先填写密钥" : "Enter a key first";
            return;
          }
          ocrBtn.disabled = ocrKeyIn.disabled = true;
          ocrMsg.setAttribute("aria-busy", "true");
          ocrMsg.className = "pf-test-conn-status";
          ocrMsg.textContent = rtReady
            ? isZh
              ? "测试中…"
              : "Testing…"
            : isZh
              ? "保存中…"
              : "Saving…";
          void (async () => {
            let phase: "save" | "test" = "save";
            try {
              if (val) {
                const saved = await this._storeSetupSecret(
                  "paddleocr-api-key",
                  val
                );
                if (!saved) {
                  throw new SecretSaveError(isZh ? "保存失败" : "Save failed");
                }
                ocrKeyIn.value = "";
                this._expressAiDraftKeys.ocr = "";
                syncC2Header();
              }
              if (!rtReady) {
                ocrMsg.className = "pf-test-conn-status is-ok";
                ocrMsg.textContent = t("credential_saved_untested");
                return;
              }
              phase = "test";
              const res = await this.getClient().ocrTestConnection();
              ocrMsg.className = `pf-test-conn-status ${res?.passed ? "is-ok" : "is-err"}`;
              ocrMsg.textContent = res?.passed
                ? isZh
                  ? "✓ 已连通"
                  : "✓ Connected"
                : formatProviderConnectionError(res?.error || "", "ocr", isZh);
            } catch (err) {
              ocrMsg.className = "pf-test-conn-status is-err";
              ocrMsg.textContent =
                phase === "save" || err instanceof SecretSaveError
                  ? t("err_secret_save_failed").replace(
                      "{reason}",
                      formatHumanError(err)
                    )
                  : formatProviderConnectionError(
                      String((err as { message?: unknown })?.message ?? err),
                      "ocr",
                      isZh
                    );
            } finally {
              ocrBtn.disabled = ocrKeyIn.disabled = false;
              ocrMsg.removeAttribute("aria-busy");
            }
          })();
        });
      } else if (this._setupExpressAiTab === "embed") {
        this._renderLocalEmbeddingCard(pane, isZh);
        const matchedPreset = matchEmbeddingPresetId(
          settings.vector_db_api_base || "",
          settings.vector_db_api_model || "",
          settings.vector_db_provider_type
        );
        const curP = this._expressCustomMode ? "custom" : matchedPreset;
        const activePreset =
          EMBEDDING_PRESETS.find((x) => x.id === curP) ?? EMBEDDING_PRESETS[0];

        // Row 1: Provider header + signup link + 6 compact chips
        const lblRow = pane.createDiv({ cls: "pf-express-label-row" });
        lblRow.createEl("strong", {
          text: isZh ? "选择向量服务商" : "Select Embedding Provider",
        });
        if (activePreset.signupUrl) {
          const shortName = isZh
            ? activePreset.shortLabelZh.split(" ·")[0]
            : activePreset.shortLabelEn.split(" ·")[0];
          lblRow.createEl("a", {
            cls: "pf-express-help-link",
            text: isZh ? `获取 ${shortName} 密钥 ↗` : `Get ${shortName} key ↗`,
            attr: {
              href: activePreset.signupUrl,
              target: "_blank",
              rel: "noopener noreferrer",
              "data-pf-testid": "express-embed-signup",
            },
          });
        }
        const chips = pane.createDiv({ cls: "pf-express-preset-chips" });
        for (const p of EMBEDDING_PRESETS) {
          const chip = chips.createEl("button", {
            cls: `pf-express-preset-chip${p.id === curP ? " is-active" : ""}`,
            text: isZh ? p.shortLabelZh : p.shortLabelEn,
            attr: {
              type: "button",
              "data-pf-testid": `express-embed-preset-${p.id}`,
            },
          });
          chip.addEventListener("click", () => {
            void (async () => {
              if (p.id !== "custom" && !(await this._switchVector(p))) return;
              this._expressCustomMode = p.id === "custom";
              this._expressFetchedModels = [];
              renderC2Body();
            })();
          });
        }

        // Row 2: Single-line Trait + Curated Model Picker (keeps official presets clutter-free)
        const metaBar = pane.createDiv({ cls: "pf-embed-meta-bar" });
        metaBar.createEl("span", {
          cls: "pf-embed-trait",
          text: isZh ? activePreset.traitZh : activePreset.traitEn,
        });
        if (curP !== "local_onnx" && curP !== "ollama") {
          pane.createDiv({
            cls: "pf-setup-compute-billing",
            text: t("setup_compute_billing_hint"),
          });
        }
        if (
          curP !== "custom" &&
          curP !== "local_onnx" &&
          activePreset.models.length > 0
        ) {
          const modelCandidates = Array.from(
            new Set([
              ...activePreset.models,
              ...this._expressFetchedModels,
              ...(settings.vector_db_api_model?.trim()
                ? [settings.vector_db_api_model.trim()]
                : []),
            ])
          );
          const mSel = metaBar.createEl("select", {
            cls: "pf-embed-model-select",
            attr: {
              "aria-label": isZh ? "选择向量模型" : "Embedding model",
              "data-pf-testid": "express-embed-model-select",
            },
          }) as HTMLSelectElement;
          const activeModel =
            (settings.vector_db_api_model || "").trim() || activePreset.model;
          for (const mName of modelCandidates) {
            const opt = mSel.createEl("option", {
              text: mName,
              attr: { value: mName },
            }) as HTMLOptionElement;
            opt.selected = mName === activeModel;
          }
          mSel.addEventListener("change", () =>
            this._setVectorDbConfig("vector_db_api_model", mSel)
          );
        }

        // Row 3: Adaptive Action Area
        if (curP === "local_onnx") {
          const localInfo = pane.createDiv({
            cls: "pf-secret-input-row",
            attr: { "data-pf-testid": "express-embed-local-free-banner" },
          });
          localInfo.createEl("span", {
            cls: "pf-test-conn-status is-ok",
            text: isZh
              ? "✓ 已选择免费本地离线模型，无需 API 密钥，无云端费用。"
              : "✓ Free built-in local offline model selected — no API key or cloud billing required.",
          });
        } else if (curP === "ollama") {
          const olRow = pane.createDiv({ cls: "pf-secret-input-row" });
          const probeBtn = olRow.createEl("button", {
            cls: "pf-btn pf-btn-secondary",
            text: isZh ? "检测本机模型" : "Detect Local Models",
            attr: { type: "button", "data-pf-testid": "express-ollama-probe" },
          });
          const testOlBtn = olRow.createEl("button", {
            cls: "pf-btn pf-btn-secondary",
            text: isZh ? "测试连接" : "Test Connection",
            attr: { type: "button", "data-pf-testid": "express-embed-save" },
          });
          const olMsg = olRow.createEl("span", { cls: "pf-test-conn-status" });
          const pullHint = pane.createDiv({
            cls: "pf-secret-input-row pf-is-hidden",
          });

          probeBtn.addEventListener("click", () => {
            probeBtn.disabled = true;
            olMsg.className = "pf-test-conn-status";
            olMsg.textContent = isZh
              ? "正在扫描本机 11434 端口…"
              : "Probing localhost:11434…";
            void this.getClient()
              .embedListModels("http://127.0.0.1:11434/v1")
              .then((res) => {
                if (!res.reachable) {
                  olMsg.className = "pf-test-conn-status is-err";
                  olMsg.textContent = isZh
                    ? "未检测到运行中的 Ollama"
                    : "Ollama is not running";
                  return;
                }
                if (res.embedding_models.length > 0) {
                  this._expressFetchedModels = res.embedding_models;
                  settings.vector_db_api_base = "http://127.0.0.1:11434/v1";
                  if (!settings.vector_db_api_model) {
                    settings.vector_db_api_model = res.embedding_models[0];
                  }
                  olMsg.className = "pf-test-conn-status is-ok";
                  olMsg.textContent = isZh
                    ? `✓ 已检测到 ${res.embedding_models.length} 个向量模型`
                    : `✓ Found ${res.embedding_models.length} embedding models`;
                  pullHint.classList.add("pf-is-hidden");
                  void this.plugin.saveSettings();
                  renderC2Body();
                } else {
                  olMsg.className = "pf-test-conn-status is-err";
                  olMsg.textContent = isZh
                    ? "Ollama 已运行，但尚未拉取向量模型"
                    : "Ollama running, no embedding model installed";
                  pullHint.textContent = "";
                  pullHint.classList.remove("pf-is-hidden");
                  pullHint.createEl("span", {
                    cls: "pf-embed-inline-hint",
                    text: isZh
                      ? "终端执行一行即可安装："
                      : "Run once in terminal:",
                  });
                  const copyPull = pullHint.createEl("button", {
                    cls: "pf-btn pf-btn-ghost",
                    text: isZh
                      ? "复制 ollama pull bge-m3"
                      : "Copy ollama pull bge-m3",
                    attr: { type: "button" },
                  });
                  copyPull.addEventListener("click", () => {
                    void navigator.clipboard?.writeText?.("ollama pull bge-m3");
                    pfNotify(
                      this,
                      isZh ? "已复制 ollama pull bge-m3" : "Copied command"
                    );
                  });
                }
              })
              .catch(() => {
                olMsg.className = "pf-test-conn-status is-err";
                olMsg.textContent = isZh
                  ? "本机探测失败"
                  : "Local probe failed";
              })
              .finally(() => {
                probeBtn.disabled = false;
              });
          });
          testOlBtn.addEventListener("click", () => {
            testOlBtn.disabled = true;
            olMsg.className = "pf-test-conn-status";
            olMsg.textContent = isZh ? "测试中…" : "Testing…";
            void this.getClient()
              .embedTestConnection()
              .then((res) => {
                olMsg.className = "pf-test-conn-status is-ok";
                olMsg.textContent = isZh
                  ? `✓ 已连通 · ${res.model} (${res.latency_ms}ms)`
                  : `✓ Connected · ${res.model} (${res.latency_ms}ms)`;
              })
              .catch((err) => {
                olMsg.className = "pf-test-conn-status is-err";
                olMsg.textContent = formatProviderConnectionError(
                  String(err?.message || err),
                  "embed",
                  isZh
                );
              })
              .finally(() => {
                testOlBtn.disabled = false;
              });
          });
        } else {
          let customBaseIn: HTMLInputElement | null = null;
          let customModelIn: HTMLInputElement | null = null;
          if (curP === "custom") {
            const cGrid = pane.createDiv({ cls: "pf-embed-custom-grid" });
            customBaseIn = cGrid.createEl("input", {
              cls: "pf-setup-input",
              attr: {
                type: "text",
                placeholder: "https://your-gateway/v1",
                "data-pf-testid": "express-embed-custom-base",
              },
            }) as HTMLInputElement;
            customBaseIn.value = settings.vector_db_api_base || "";
            customBaseIn.addEventListener("change", () => {
              this._setVectorDbConfig("vector_db_api_base", customBaseIn!);
            });

            const mRow = cGrid.createDiv({ cls: "pf-embed-model-row" });
            customModelIn = mRow.createEl("input", {
              cls: "pf-setup-input",
              attr: {
                type: "text",
                placeholder: isZh ? "模型名（如 BAAI/bge-m3）" : "Model name",
                "data-pf-testid": "express-embed-custom-model",
              },
            }) as HTMLInputElement;
            customModelIn.value = settings.vector_db_api_model || "";
            customModelIn.addEventListener("change", () => {
              this._setVectorDbConfig("vector_db_api_model", customModelIn!);
            });
            const fetchBtn = mRow.createEl("button", {
              cls: "pf-btn pf-btn-secondary",
              text: isZh ? "拉取模型" : "Fetch",
              attr: {
                type: "button",
                "data-pf-testid": "express-embed-fetch-models",
              },
            });
            const fetchedSlot = pane.createDiv({
              cls: "pf-embed-fetched-chips pf-is-hidden",
            });
            fetchBtn.addEventListener("click", () => {
              const targetBase = customBaseIn?.value.trim();
              if (!targetBase) return;
              fetchBtn.disabled = true;
              fetchedSlot.classList.remove("pf-is-hidden");
              fetchedSlot.textContent = isZh ? "拉取中…" : "Fetching…";
              void this.getClient()
                .embedListModels(targetBase)
                .then((res) => {
                  fetchedSlot.textContent = "";
                  const picks =
                    res.embedding_models.length > 0
                      ? res.embedding_models
                      : res.models;
                  if (!res.reachable || picks.length === 0) {
                    fetchedSlot.createEl("span", {
                      cls: "pf-embed-inline-hint",
                      text: isZh
                        ? "该网关未返回模型列表，请在上方直接手填。"
                        : "Gateway returned no list; type model name above.",
                    });
                    return;
                  }
                  for (const id of picks.slice(0, 8)) {
                    const mChip = fetchedSlot.createEl("button", {
                      cls: `pf-express-preset-chip${customModelIn?.value.trim() === id ? " is-active" : ""}`,
                      text: id,
                      attr: { type: "button" },
                    });
                    mChip.addEventListener("click", () => {
                      if (customModelIn) {
                        customModelIn.value = id;
                        this._setVectorDbConfig(
                          "vector_db_api_model",
                          customModelIn
                        );
                      }
                    });
                  }
                })
                .catch(() => {
                  fetchedSlot.textContent = "";
                  fetchedSlot.createEl("span", {
                    cls: "pf-embed-inline-hint",
                    text: isZh
                      ? "拉取失败，可直接手填模型名。"
                      : "Fetch failed; type manually.",
                  });
                })
                .finally(() => {
                  fetchBtn.disabled = false;
                });
            });
          }

          const memRow = pane.createDiv({ cls: "pf-secret-input-row" });
          const memKeyIn = appendSecretInput(
            memRow,
            settings._vector_db_configured
              ? t("settings_secret_saved_placeholder")
              : t("settings_embed_key_placeholder"),
            "express-embed"
          );
          if (this._expressAiDraftKeys.embed) {
            memKeyIn.value = this._expressAiDraftKeys.embed;
          }
          memKeyIn.addEventListener("input", () => {
            this._expressAiDraftKeys.embed = memKeyIn.value;
          });
          const memBtn = memRow.createEl("button", {
            cls: "pf-btn pf-btn-secondary",
            text: rtReady
              ? isZh
                ? "保存并测试连接"
                : "Save & Test"
              : isZh
                ? "保存密钥"
                : "Save Key",
            attr: {
              type: "button",
              "data-pf-testid": "express-embed-save",
              ...(rtReady
                ? {}
                : {
                    title: isZh
                      ? "请先安装并启动本地引擎后再保存密钥"
                      : "Install and start the local engine before saving keys",
                  }),
            },
          });
          memBtn.disabled = !rtReady;
          const memMsg = pane.createEl("span", {
            cls: "pf-test-conn-status",
            attr: { role: "status" },
          });
          memBtn.addEventListener("click", () => {
            const val = memKeyIn.value.trim();
            if (!val && !rtReady) {
              memMsg.textContent = isZh ? "请先填写密钥" : "Enter a key first";
              return;
            }
            memBtn.disabled = memKeyIn.disabled = true;
            memMsg.setAttribute("aria-busy", "true");
            memMsg.className = "pf-test-conn-status";
            memMsg.textContent = rtReady
              ? isZh
                ? "测试中…"
                : "Testing…"
              : isZh
                ? "保存中…"
                : "Saving…";
            void (async () => {
              let phase: "save" | "test" = "save";
              try {
                if (val) {
                  const saved = await this._storeSetupSecret(
                    "vector-db-api-key",
                    val
                  );
                  if (!saved) {
                    throw new SecretSaveError(
                      isZh ? "保存失败" : "Save failed"
                    );
                  }
                  memKeyIn.value = "";
                  this._expressAiDraftKeys.embed = "";
                  syncC2Header();
                }
                if (!rtReady) {
                  memMsg.className = "pf-test-conn-status is-ok";
                  memMsg.textContent = t("credential_saved_untested");
                  return;
                }
                phase = "test";
                const res = await this.getClient().embedTestConnection();
                memMsg.className = "pf-test-conn-status is-ok";
                memMsg.textContent = isZh
                  ? `✓ 已连通 · ${res.model} (${res.latency_ms}ms)`
                  : `✓ Connected · ${res.model} (${res.latency_ms}ms)`;
              } catch (err) {
                memMsg.className = "pf-test-conn-status is-err";
                memMsg.textContent =
                  phase === "save" || err instanceof SecretSaveError
                    ? t("err_secret_save_failed").replace(
                        "{reason}",
                        formatHumanError(err)
                      )
                    : formatProviderConnectionError(
                        String((err as { message?: unknown })?.message ?? err),
                        "embed",
                        isZh
                      );
              } finally {
                memBtn.disabled = memKeyIn.disabled = false;
                memMsg.removeAttribute("aria-busy");
              }
            })();
          });
        }
      } else {
        const lblRow = pane.createDiv({ cls: "pf-express-label-row" });
        lblRow.createEl("strong", {
          text: isZh
            ? "EasyScholar · 精确获取 JCR 影响因子与中科院分区（不填默认使用开源指标 ≈）"
            : "EasyScholar · Exact JCR Impact Factor & Partitions",
        });
        lblRow.createEl("a", {
          cls: "pf-express-help-link",
          text: isZh ? "前往 EasyScholar ↗" : "Visit EasyScholar ↗",
          attr: {
            href: "https://www.easyscholar.cc/",
            target: "_blank",
            rel: "noopener noreferrer",
          },
        });
        const esRow = pane.createDiv({ cls: "pf-secret-input-row" });
        const esKeyIn = appendSecretInput(
          esRow,
          settings._easyscholar_configured
            ? t("settings_secret_saved_placeholder")
            : t("settings_easyscholar_placeholder"),
          "express-es"
        );
        if (this._expressAiDraftKeys.easyscholar) {
          esKeyIn.value = this._expressAiDraftKeys.easyscholar;
        }
        esKeyIn.addEventListener("input", () => {
          this._expressAiDraftKeys.easyscholar = esKeyIn.value;
        });
        const esSaveBtn = esRow.createEl("button", {
          cls: "pf-btn pf-btn-secondary",
          text: t("config_save"),
          attr: {
            type: "button",
            "data-pf-testid": "express-es-save",
            ...(rtReady
              ? {}
              : {
                  title: isZh
                    ? "请先安装并启动本地引擎后再保存密钥"
                    : "Install and start the local engine before saving keys",
                }),
          },
        });
        esSaveBtn.disabled = !rtReady;
        const esMsg = pane.createEl("span", { cls: "pf-test-conn-status" });
        esSaveBtn.addEventListener("click", () => {
          const val = esKeyIn.value.trim();
          if (!val) return;
          esSaveBtn.disabled = true;
          esMsg.className = "pf-test-conn-status";
          esMsg.textContent = isZh ? "保存中…" : "Saving…";
          void this._authSetSecret("easyscholar", val)
            .then((res) => {
              if (!res.ok) {
                esMsg.className = "pf-test-conn-status is-err";
                esMsg.textContent = t("err_secret_save_failed").replace(
                  "{reason}",
                  res.error || t("settings_save_failed")
                );
                return;
              }
              settings._easyscholar_configured = true;
              settings.journal_metrics_mode = "auto";
              esKeyIn.value = "";
              this._expressAiDraftKeys.easyscholar = "";
              esMsg.className = "pf-test-conn-status is-ok";
              esMsg.textContent = t("credential_saved_untested");
              syncC2Header();
              void this.plugin.saveSettings();
            })
            .finally(() => {
              esSaveBtn.disabled = false;
            });
        });
      }
    };
    renderC2Body();

    if (this._setupFeedback) {
      wrapper.createEl("p", {
        cls:
          this._setupOperation === "failed" ? "pf-setup-warn" : "pf-setup-ok",
        text: this._setupFeedback,
        attr: { "data-pf-sync-feedback": "" },
      });
    }
    if (this._setupFailureDetail && this._setupOperation === "failed") {
      wrapper.createEl("p", {
        cls: "pf-setup-failure-detail",
        text: this._setupFailureDetail,
      });
    }

    // Inline 1-line proxy recovery bar (only shown when download/setup fails!)
    if (this._setupOperation === "failed" && !rtReady) {
      const proxyBox = wrapper.createDiv({
        cls: "pf-express-card pf-proxy-recovery",
        attr: { "data-pf-testid": "express-proxy-recovery" },
      });
      proxyBox.createEl("p", {
        cls: "setting-item-description",
        text: isZh
          ? "校园网 / 医院内网下载受限？可填写本地代理地址（如 http://127.0.0.1:7890）后重试："
          : "Network restricted? Enter a local proxy URL (e.g. http://127.0.0.1:7890) and retry:",
      });
      const proxyRow = proxyBox.createDiv({ cls: "pf-setup-path-row" });
      const proxyIn = proxyRow.createEl("input", {
        cls: "pf-setup-input",
        attr: {
          type: "text",
          placeholder: "http://127.0.0.1:7890",
          "data-pf-testid": "express-proxy-input",
        },
      }) as HTMLInputElement;
      proxyIn.value = this._setupProxyUrl;
      proxyIn.addEventListener("input", () => {
        this._setupProxyUrl = proxyIn.value;
      });
      renderActionButton(proxyRow, {
        label: isZh ? "使用代理重试安装" : "Retry with Proxy",
        variant: "secondary",
        onClick: () => {
          this._setupProxyUrl = proxyIn.value.trim();
          this._downloadNativeEngine({ autoContinueSetup: true });
        },
      });
    }

    // ── Sticky Action Bar (Linear / Raycast style) ──
    const footer = wrapper.createDiv({ cls: "pf-express-footer" });
    footerSummaryEl = footer.createEl("span", {
      cls: "pf-express-footer-summary",
      text: "",
    });
    const fActions = footer.createDiv({ cls: "pf-express-footer-actions" });
    renderActionButton(fActions, {
      label: isZh ? "稍后配置，先逛逛" : t("setup_nav_later"),
      variant: "ghost",
      disabled:
        this._setupOperation === "running" ||
        expressRuntimeInProgress ||
        isImporting,
      onClick: () => this._goHome(),
    });
    rtStepTag =
      liveRuntime && liveRuntime.total > 0 && liveRuntime.current > 0
        ? ` (${liveRuntime.current}/${liveRuntime.total})`
        : "";
    syncStepTag =
      liveSync && liveSync.total > 0 && liveSync.current > 0
        ? ` (${liveSync.current}/${liveSync.total})`
        : "";
    let primaryLabel: string;
    if (daemonUpdating) {
      primaryLabel = isZh ? "正在更新本地服务…" : "Updating local service…";
    } else if (rtChecking) {
      primaryLabel = isZh ? "正在检测运行环境…" : "Checking engine…";
    } else if (expressRuntimeInProgress) {
      primaryLabel = isZh
        ? `正在准备 PaperForge 引擎${rtStepTag}…`
        : `Preparing PaperForge engine${rtStepTag}…`;
    } else if (isImporting) {
      primaryLabel =
        this._setupPhase === "configuring"
          ? isZh
            ? "正在写入文献库配置…"
            : "Configuring library…"
          : isZh
            ? `正在导入文献库${syncStepTag}…`
            : `Importing library${syncStepTag}…`;
    } else {
      primaryLabel = formatScopeCtaLabel(computeScope());
    }
    primaryBtnEl = renderActionButton(fActions, {
      label: primaryLabel,
      disabled: ctaBusy,
      onClick: () => {
        if (ctaBusy) return;
        const sc = computeScope();
        if (sc.requiresFolderChoice) {
          if (scopeBoxEl) {
            scopeBoxEl.scrollIntoView({ behavior: "smooth", block: "center" });
            scopeBoxEl.classList.add("pf-zotero-scope-pulse");
            window.setTimeout(
              () => scopeBoxEl?.classList.remove("pf-zotero-scope-pulse"),
              1500
            );
          }
          pfNotify(
            this,
            !sc.collectionsKnown
              ? isZh
                ? this._zoteroDetectError
                  ? "文件夹检测失败，请重新检测后再选择导入范围（不会自动导入全库），已有选择已保留。"
                  : "正在检测 Zotero 文件夹，检测完成后请再选择导入范围（不会自动导入全库）。"
                : this._zoteroDetectError
                  ? "Folder detection failed. Re-detect, then choose an import scope (nothing is auto-imported); your previous selection is retained."
                  : "Still detecting Zotero folders. Choose an import scope after detection finishes (nothing is auto-imported)."
              : isZh
                ? sc.isLargeLibrary
                  ? `你的 Zotero 共有 ${paperCnt} 篇文献：请先勾选要导入的文件夹（或勾选“导入整个 Zotero 文库”）`
                  : `请先勾选要导入的 Zotero 文件夹（或勾选“导入整个 Zotero 文库”）`
                : sc.isLargeLibrary
                  ? `Large library (${paperCnt} papers): please select at least one Zotero folder above (or check "Import entire library").`
                  : `Please select at least one Zotero folder above (or check "Import entire library").`,
            4500
          );
          return;
        }
        if (!rtReady) {
          void this.plugin.saveSettings();
          this._downloadNativeEngine({ autoContinueSetup: true });
          return;
        }
        this._applyLibraryConfiguration({ autoCompleteOnSuccess: true });
      },
    });
    updateReadySummary();
  }

  _renderSetupStageFoundation(containerEl: HTMLElement): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    this._refreshRuntimeStatus();
    const ready =
      this._isNativeEngineReady() ||
      this._runtimeStatus?.runtime_ready === true;

    new Setting(containerEl).setName(t("setup_foundation_title")).setHeading();
    containerEl.createDiv({
      cls: "pf-setup-byok-note",
      text: t("setup_byok_notice"),
    });
    containerEl.createEl("p", { text: t("setup_foundation_desc") });
    const statusUnknown =
      !ready && !this._runtimeStatusError && this._runtimeStatusLoading;
    containerEl.createEl("p", {
      text: statusUnknown
        ? t("setup_runtime_checking")
        : ready
          ? t("setup_runtime_ready")
          : (this._runtimeStatusError ?? t("setup_runtime_missing")),
      cls: ready ? "pf-setup-ok" : "pf-setup-status",
    });
    if (this._setupReinstallRequested || (!ready && !statusUnknown)) {
      if (this._nativeEngineDownloading) {
        containerEl.createEl("p", {
          cls: "pf-setup-status",
          text: t("runtime_installing"),
        });
        const bar = containerEl.createDiv({ cls: "pf-runtime-stage-bar" });
        const fill = bar.createDiv({ cls: "pf-runtime-stage-fill" });
        fill.classList.add("is-indeterminate");
      } else {
        renderActionButton(containerEl, {
          label: this._setupReinstallRequested
            ? t("runtime_reinstall_btn")
            : t("runtime_install_btn"),
          onClick: () => this._downloadNativeEngine(),
        });
      }
    }
    renderActionButton(containerEl, {
      label: t("setup_runtime_refresh"),
      variant: "secondary",
      onClick: () => {
        this._refreshRuntimeStatus(true);
        this.display();
      },
    });

    const nav = containerEl.createDiv({ cls: "pf-setup-nav" });
    renderActionButton(nav, {
      label: t("setup_nav_later"),
      variant: "ghost",
      onClick: () => {
        this._setupStage = 1;
        this.activeTab = "overview";
        this._setupJourneyDismissedForSession = true;
        this._setupJourneyExplicitlyOpened = false;
        this.display();
      },
    });
    renderActionButton(nav, {
      label: t("setup_nav_continue"),
      disabled: !ready && !this._nativeEngineDownloading,
      onClick: () => {
        this._setupStage = 2;
        this.display();
      },
    });
  }

  /** Names of BBT JSON exports already present in the canonical folder. */
  private _listBbtExports(exportsDir: string): string[] {
    if (process.env.PF_INCLUDE_GALLERY === "0") return [];
    try {
      if (!fs.existsSync(exportsDir))
        fs.mkdirSync(exportsDir, { recursive: true });
      return fs
        .readdirSync(exportsDir)
        .filter((f: string) => f.toLowerCase().endsWith(".json"))
        .sort();
    } catch {
      return [];
    }
  }

  private _maybeAutoDetectZotero(force = false): void {
    const client = this._tryGetClient();
    if (!client || typeof client.zoteroDetect !== "function") return;
    if (this._zoteroDetectBusy || (this._zoteroDetectRan && !force)) return;
    this._zoteroDetectRan = true;
    this._zoteroDetectBusy = true;
    this._zoteroDetectError = null;
    const currentHint = () =>
      (this.plugin.settings.zotero_data_dir || "").trim();
    const hint = currentHint();
    if (hint && this._zoteroDetectData?.zotero_dir !== hint)
      this._zoteroDetectData = null;
    void client
      .zoteroDetect(hint || undefined)
      .then((res) => {
        if (hint !== currentHint()) return;
        // Keep auto-detected Zotero path in memory only until the user
        // confirms setup/save so unconfigured vaults never leak a configured path.
        this._zoteroDetectData = res;
        if (!res?.found && hint && fs.existsSync(hint)) {
          this._zoteroDetectError =
            getActiveLang(this.app) === "zh"
              ? "未在该目录检测到 Zotero 数据库"
              : "No Zotero database found in this folder";
        }
      })
      .catch((err) => {
        if (hint === currentHint())
          this._zoteroDetectError = this._formatSetupFailure(err);
      })
      .finally(() => {
        this._zoteroDetectBusy = false;
        if (hint !== currentHint()) this._maybeAutoDetectZotero(true);
        this._scheduleDisplay();
      });
  }

  /**
   * Stage 2 is a beginner-friendly 3-step flow powered by direct zotero.sqlite reading:
   *   1 Locate Zotero data folder (auto-detected) -> 2 Pick collections & topic layout
   *   with live interactive preview -> 3 One-click Save & Sync (hidden default dirs).
   */
  _renderSetupStageLibrary(containerEl: HTMLElement): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    const env =
      this._capabilityState?.library ?? createUnknownEnvelope("library");
    const needsProbe =
      (env.capability_state === "unknown" &&
        env.updated_at === new Date(0).toISOString()) ||
      (env.user_state === "detection_failed" &&
        env.reason.code.endsWith(".stale"));
    if (needsProbe && !this._attemptedProbes.has("library")) {
      this._attemptedProbes.add("library");
      this._probeModule("library");
    }

    const settings = this.plugin.settings;
    this._maybeAutoDetectZotero();

    const vaultPath = (this.app.vault.adapter as any).basePath as string;
    const sysDir = settings.system_dir?.trim() || "System";
    const sysLeaf = sysDir
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop();
    const exportsDir =
      sysLeaf === ".paperforge"
        ? path.join(vaultPath, sysDir, "exports")
        : path.join(vaultPath, sysDir, "PaperForge", "exports");
    const zotero = (settings.zotero_data_dir || "").trim();
    const zoteroOk =
      Boolean(this._zoteroDetectData?.found) ||
      (!!zotero && fs.existsSync(zotero));
    const bbtFiles = this._listBbtExports(exportsDir);
    const useLegacyBbt = settings.zotero_source_mode === "bbt";
    const detectedCols = this._zoteroDetectData?.collections ?? [];
    const detectedTopCols = detectedCols.filter((c) => c.top_level !== false);
    const selectableSetupCols =
      detectedTopCols.length > 0 ? detectedTopCols : detectedCols;
    const scopeEval = evaluateZoteroImportScope({
      totalPapers: this._zoteroDetectData?.total_papers ?? 0,
      collections: selectableSetupCols,
      selected: settings.zotero_selected_collections,
      collectionsKnown: this._zoteroCollectionsKnown(),
    });
    const scopeOk = useLegacyBbt
      ? bbtFiles.length > 0
      : zoteroOk && !scopeEval.requiresFolderChoice;
    const libReady = env.user_state === "ready";
    const running = this._setupOperation === "running";
    const isZh = getActiveLang(this.app) === "zh";

    new Setting(containerEl).setName(t("setup_library_title")).setHeading();
    containerEl.createEl("p", {
      text: isZh
        ? "无需安装任何 Zotero 导出插件，直接自动读取你的 Zotero 文库目录与课题分组。"
        : t("setup_library_desc"),
    });
    if (libReady) {
      containerEl.createEl("p", {
        cls: "pf-setup-ok",
        text: t("setup_library_ready"),
      });
    } else if (env.reason?.code !== "library.config_missing") {
      containerEl.createEl("p", {
        cls: "pf-setup-status",
        text: this._getModuleConsequence("library", env),
      });
    }
    if (this._setupOperation === "running") {
      containerEl.createEl("p", {
        cls: "pf-setup-status",
        text: this._setupFeedback || t("setup_library_configuring"),
        attr: { "data-pf-sync-feedback": "" },
      });
    } else if (this._setupFeedback) {
      containerEl.createEl("p", {
        cls:
          this._setupOperation === "failed" ? "pf-setup-warn" : "pf-setup-ok",
        text: this._setupFeedback,
        attr: { "data-pf-sync-feedback": "" },
      });
    }

    if (this._setupOperation === "failed" && this._setupFailureDetail) {
      containerEl.createEl("p", {
        cls: "pf-setup-failure-detail",
        text: this._setupFailureDetail,
      });
    }

    const steps = [
      {
        id: "zotero",
        title: t("setup_step_zotero"),
        done: zoteroOk || libReady,
      },
      {
        id: "scope",
        title: isZh ? "选择同步课题与目录组织方式" : "Topics & Folder Layout",
        done: scopeOk || libReady,
      },
      { id: "verify", title: t("setup_step_verify_title"), done: libReady },
    ];
    const currentId = steps.find((step) => !step.done)?.id ?? null;
    const openId = this._setupOpenStep ?? currentId;

    const flow = containerEl.createDiv({ cls: "pf-setup-flow" });
    for (const [index, step] of steps.entries()) {
      const row = flow.createDiv({ cls: "pf-setup-flow-step" });
      row.dataset.state = step.done
        ? "done"
        : step.id === currentId
          ? "current"
          : "pending";
      const head = row.createDiv({ cls: "pf-setup-flow-head" });
      head.createEl("span", { cls: "pf-step-num", text: String(index + 1) });
      head.createEl("span", { cls: "pf-step-title", text: step.title });
      head.createEl("span", {
        cls: "pf-step-state",
        text: step.done
          ? "\u2713 " + t("setup_step_done")
          : step.id === currentId
            ? t("setup_step_todo")
            : "",
      });
      if (!step.done && step.id !== currentId && step.id !== "scope") {
        row.createEl("p", {
          cls: "caption pf-step-hint",
          text: t("setup_step_" + step.id + "_desc"),
        });
      }

      if (step.done && openId !== step.id) {
        const summary = row.createDiv({ cls: "pf-setup-flow-summary" });
        summary.createEl("span", {
          text:
            step.id === "zotero"
              ? zotero +
                (this._zoteroDetectData?.found
                  ? t("settings_zotero_papers_count").replace(
                      "{count}",
                      String(this._zoteroDetectData.total_papers)
                    )
                  : "")
              : step.id === "scope"
                ? useLegacyBbt
                  ? bbtFiles.join(", ")
                  : (settings.domain_mode === "unified"
                      ? t("settings_zotero_mode_flat")
                      : t("settings_zotero_mode_topic")) +
                    (scopeEval.explicitAll ||
                    (!scopeEval.requiresFolderChoice &&
                      scopeEval.selectedKeys.length === 0)
                      ? t("settings_zotero_all_cols")
                      : t("settings_zotero_selected_cols").replace(
                          "{count}",
                          String(scopeEval.selectedKeys.length)
                        ))
                : [
                    settings.literature_dir || "Literature",
                    settings.resources_dir || "Resources",
                    settings.base_dir || "Bases",
                  ].join(" · "),
        });
        summary
          .createEl("button", {
            cls: "pf-setup-flow-edit",
            text: t("setup_step_edit"),
            attr: { type: "button" },
          })
          .addEventListener("click", () => {
            this._setupOpenStep = step.id;
            this.display();
          });
        continue;
      }
      if (step.id !== currentId && !step.done && openId !== step.id) continue;

      const body = row.createDiv({ cls: "pf-setup-flow-body" });
      if (step.id === "zotero") {
        if (this._zoteroDetectData?.found) {
          body.createEl("p", {
            cls: "pf-setup-ok",
            text: isZh
              ? `✓ 已自动定位 Zotero 数据目录（共检测到 ${this._zoteroDetectData.total_papers} 篇文献）`
              : `✓ Auto-detected Zotero library (${this._zoteroDetectData.total_papers} papers)`,
          });
        } else {
          body.createEl("p", {
            cls: "caption",
            text: t("setup_library_zotero_hint"),
          });
        }
        const inputRow = body.createDiv({ cls: "pf-setup-path-row" });
        const input = inputRow.createEl("input", {
          cls: "pf-setup-input",
          attr: {
            type: "text",
            placeholder: t("setup_step_zotero_placeholder"),
          },
        }) as HTMLInputElement;
        input.value =
          settings.zotero_data_dir ||
          (this._zoteroDetectData?.found
            ? this._zoteroDetectData.zotero_dir || ""
            : "");
        const applyZoteroDir = (dir: string) => {
          this._libraryConfigDraftDirty = true;
          settings.zotero_data_dir = dir.trim();
          input.value = settings.zotero_data_dir;
          this._setupOpenStep = null;
          void this.plugin.saveSettings();
          this._maybeAutoDetectZotero(true);
          this.display();
        };
        input.addEventListener("change", () => applyZoteroDir(input.value));
        inputRow
          .createEl("button", {
            cls: "pf-btn pf-btn-secondary",
            text: t("setup_zotero_browse"),
            attr: { type: "button" },
          })
          .addEventListener("click", () => {
            void this._pickFolderPath(body).then((picked) => {
              if (picked) applyZoteroDir(picked);
            });
          });
        inputRow
          .createEl("button", {
            cls: "pf-btn pf-btn-secondary",
            text: t("setup_zotero_use_default"),
            attr: { type: "button" },
          })
          .addEventListener("click", () => {
            const home = os.homedir();
            const candidates = [
              path.join(home, "Zotero"),
              path.join(home, ".var", "app", "org.zotero.Zotero", "Zotero"),
              path.join(home, "snap", "zotero-snap", "common", "Zotero"),
            ];
            const found =
              candidates.find((cand) => {
                try {
                  return fs.existsSync(cand);
                } catch {
                  return false;
                }
              }) ?? candidates[0];
            applyZoteroDir(found);
          });
        if (
          zotero &&
          (/[/\\]program files(?:\s*\(x86\))?[/\\]/i.test(zotero) ||
            /[/\\]applications[/\\]zotero\.app(?:[/\\]|$)/i.test(zotero) ||
            /zotero\.(?:exe|app)$/i.test(zotero))
        ) {
          body.createEl("p", {
            cls: "pf-setup-warn",
            text: t("setup_zotero_progfiles_warn"),
          });
        }
      } else if (step.id === "scope") {
        const previewHost = body.createDiv();
        const allCols = this._zoteroDetectData?.collections ?? [];
        const topCols = allCols.filter((c) => c.top_level !== false);
        const listToShow = topCols.length > 0 ? topCols : allCols;
        const paperCnt = this._zoteroDetectData?.total_papers ?? 0;
        const curMode =
          settings.domain_mode === "unified" ? "unified" : "per_collection";

        let scopeContinueBtn: HTMLButtonElement | null = null;
        const redrawPreview = () => {
          const sc = evaluateZoteroImportScope({
            totalPapers: paperCnt,
            collections: listToShow,
            selected: settings.zotero_selected_collections,
            collectionsKnown: this._zoteroCollectionsKnown(),
          });
          if (scopeContinueBtn) {
            scopeContinueBtn.disabled =
              !useLegacyBbt && sc.requiresFolderChoice;
          }
          const pickedCols =
            sc.selectedKeys.length > 0
              ? listToShow.filter((c) => sc.selectedKeys.includes(c.key))
              : listToShow;
          renderDomainModePreview(previewHost, {
            domainMode:
              settings.domain_mode === "unified" ? "unified" : "per_collection",
            collections: pickedCols,
            litDir: settings.literature_dir || "Literature",
            isZh,
          });
        };

        if (!useLegacyBbt) {
          body.createEl("p", {
            cls: "caption",
            text: isZh
              ? "1) 选择需要导入到 Obsidian 的 Zotero 文件夹（也可在底部勾选「导入整个 Zotero 文库」）："
              : '1) Choose Zotero folders to import (or check "Import entire library" at the bottom):',
          });
          if (listToShow.length > 0) {
            this._renderZoteroFolderScopeBox(body, {
              isZh,
              totalPapers: paperCnt,
              collections: listToShow,
              settings,
              onScopeChange: redrawPreview,
            });
          } else {
            const emptyRow = body.createDiv({ cls: "pf-lib-detect-empty-row" });
            emptyRow.createEl("span", {
              cls: this._zoteroDetectError
                ? "pf-setup-warn"
                : "setting-item-description",
              text:
                (this._zoteroDetectBusy
                  ? t("settings_zotero_scanning_cols")
                  : this._zoteroDetectError
                    ? t("library_folders_detect_error").replace(
                        "{err}",
                        this._zoteroDetectError
                      )
                    : t("settings_zotero_sync_all_hint")) +
                this._retainedZoteroScopeNote(isZh),
            });
            if (!this._zoteroDetectBusy) {
              emptyRow
                .createEl("button", {
                  cls: "pf-btn pf-btn-secondary",
                  text: t("library_folders_retry"),
                  attr: {
                    type: "button",
                    "data-pf-testid": "zotero-detect-retry-btn",
                  },
                })
                .addEventListener("click", () => {
                  this._maybeAutoDetectZotero(true);
                  this.display();
                });
            }
          }

          body.createEl("p", {
            cls: "caption",
            text: isZh
              ? "2) 选择同步后 Obsidian 内的组织方式（下方实时预览生效效果）："
              : "2) Choose how folders are organized (live preview updates below):",
          });
          const modeGrid = body.createDiv({ cls: "pf-mode-choice-grid" });
          const modeOptions: Array<{
            id: "per_collection" | "unified";
            title: string;
            desc: string;
          }> = [
            {
              id: "per_collection",
              title: isZh
                ? "按课题文件夹自动分组（推荐）"
                : "Group by Zotero top folders (Recommended)",
              desc: isZh
                ? "每个顶级 Zotero 文件夹对应一个专题分区，同时仍汇总在一张 Base 总表。"
                : "Each top collection maps cleanly to a topic zone inside one master Base.",
            },
            {
              id: "unified",
              title: isZh
                ? "全部放一起，只靠总表筛选"
                : "Single unified folder, filter inside Base",
              desc: isZh
                ? "不拆分子文件夹，所有文献放进同一目录，在总表顶部直接用多维筛选查看。"
                : "Put all papers together and slice purely via the sticky Base filter bar.",
            },
          ];
          const cardEls: HTMLButtonElement[] = [];
          for (const opt of modeOptions) {
            const card = modeGrid.createEl("button", {
              cls: `pf-mode-choice-card${curMode === opt.id ? " is-selected" : ""}`,
              attr: { type: "button" },
            });
            cardEls.push(card);
            card.createEl("span", {
              cls: "pf-mode-choice-title",
              text: opt.title,
            });
            card.createEl("span", {
              cls: "pf-mode-choice-desc",
              text: opt.desc,
            });
            card.addEventListener("click", () => {
              settings.domain_mode = opt.id;
              settings.zotero_source_mode = "sqlite";
              for (const el of cardEls) el.classList.remove("is-selected");
              card.classList.add("is-selected");
              void this.plugin.saveSettings();
              redrawPreview();
            });
          }
          redrawPreview();

          const ifDetails = body.createEl("details", {
            cls: "pf-adv-inline-details",
          });
          ifDetails.createEl("summary", {
            text: isZh
              ? "进阶可选：配置 EasyScholar 密钥获取精确 JCR IF 与中科院分区（不填默认使用开源学术指标 ≈）"
              : "Optional: EasyScholar key for exact JCR IF & CAS partitions",
          });
          const esRow = ifDetails.createDiv({ cls: "pf-test-conn-row" });
          const esKey = esRow.createEl("input", {
            cls: "pf-setup-input",
            attr: {
              type: "password",
              placeholder: settings._easyscholar_configured
                ? t("settings_secret_saved_placeholder")
                : t("settings_easyscholar_placeholder"),
            },
          }) as HTMLInputElement;
          const esBtn = esRow.createEl("button", {
            cls: "pf-btn pf-btn-secondary",
            text: t("config_save"),
            attr: { type: "button" },
          });
          const esMsg = esRow.createEl("span", { cls: "pf-test-conn-status" });
          esBtn.addEventListener("click", () => {
            const v = esKey.value.trim();
            if (!v) return;
            void this._authSetSecret("easyscholar", v).then((res) => {
              if (!res.ok) {
                esMsg.className = "pf-test-conn-status is-err";
                esMsg.textContent = t("err_secret_save_failed").replace(
                  "{reason}",
                  res.error || t("settings_save_failed")
                );
                return;
              }
              settings._easyscholar_configured = true;
              settings.journal_metrics_mode = "auto";
              esKey.value = "";
              esMsg.className = "pf-test-conn-status is-ok";
              esMsg.textContent = t("credential_saved_untested");
              void this.plugin.saveSettings();
            });
          });
        }

        const legacyDetails = body.createEl("details", {
          cls: "pf-adv-inline-details",
        });
        legacyDetails.createEl("summary", {
          text: isZh
            ? "兼容选项：切换旧版 Better BibTeX 手工导出 JSON 模式"
            : "Legacy mode: Better BibTeX JSON exports",
        });
        const modeSwitch = legacyDetails.createEl("button", {
          cls: "pf-btn pf-btn-secondary",
          text: useLegacyBbt
            ? t("settings_zotero_switch_sqlite")
            : t("settings_zotero_switch_bbt"),
          attr: { type: "button" },
        });
        modeSwitch.addEventListener("click", () => {
          this._libraryConfigDraftDirty = true;
          settings.zotero_source_mode = useLegacyBbt ? "sqlite" : "bbt";
          void this.plugin.saveSettings();
          this.display();
        });
        if (useLegacyBbt) {
          const targetRow = legacyDetails.createDiv({
            cls: "pf-setup-path-row",
          });
          targetRow.createEl("code", {
            cls: "pf-setup-path-value",
            text: exportsDir,
          });
          targetRow
            .createEl("button", {
              cls: "pf-btn pf-btn-secondary",
              text: t("setup_bbt_open_folder"),
              attr: { type: "button" },
            })
            .addEventListener("click", () => {
              try {
                const { shell } = require("electron") as {
                  shell: { openPath: (p: string) => Promise<string> };
                };
                fs.mkdirSync(exportsDir, { recursive: true });
                void shell.openPath(exportsDir);
              } catch {
                pfNotify(this, exportsDir);
              }
            });
        }

        const scopeActions = body.createDiv({ cls: "pf-setup-step-actions" });
        scopeContinueBtn = scopeActions.createEl("button", {
          cls: "pf-btn pf-btn-primary",
          text: isZh ? "确认并继续下一步" : "Continue to Step 3",
          attr: { type: "button", "data-pf-testid": "setup-scope-continue" },
        }) as HTMLButtonElement;
        scopeContinueBtn.disabled =
          !useLegacyBbt && scopeEval.requiresFolderChoice;
        scopeContinueBtn.addEventListener("click", () => {
          this._setupOpenStep = "verify";
          this.display();
        });
      } else {
        body.createEl("p", {
          cls: "caption",
          text: isZh
            ? "一切已按最佳实践预置完成，点击下方按钮立即同步你的 Zotero 文献库。"
            : "Everything is ready with recommended defaults. Click below to save and sync your library.",
        });
        const customFoldersDetails = body.createEl("details", {
          cls: "pf-adv-inline-details",
        });
        customFoldersDetails.createEl("summary", {
          text: isZh
            ? "高级：自定义 Vault 文件夹名称（推荐保持默认）"
            : "Advanced: customize folder names in vault",
        });
        const folders = customFoldersDetails.createDiv({
          cls: "pf-setup-folder-grid",
        });
        const hydratedLib =
          Boolean(this._getVaultBasePath()) &&
          !resolveVaultPaths(this._getVaultBasePath())?.configWarning;
        const defaultSysDirHint = hydratedLib ? "System" : ".paperforge";
        const folders_: Array<
          [
            keyof typeof settings &
              ("system_dir" | "resources_dir" | "literature_dir" | "base_dir"),
            string,
            string,
            string,
          ]
        > = [
          ["system_dir", "dir_system", defaultSysDirHint, "folder_help_system"],
          [
            "resources_dir",
            "dir_resources",
            "Resources",
            "folder_help_resources",
          ],
          ["literature_dir", "dir_notes", "Literature", "folder_help_notes"],
          ["base_dir", "dir_base", "Bases", "folder_help_base"],
        ];
        for (const [key, labelKey, fallback, helpKey] of folders_) {
          const field = folders.createDiv({ cls: "pf-setup-field" });
          field.createEl("label", { text: t(labelKey) });
          const input = field.createEl("input", {
            cls: "pf-setup-input",
            attr: { type: "text", placeholder: fallback },
          }) as HTMLInputElement;
          input.value = settings[key] || "";
          field.createEl("span", { cls: "caption", text: t(helpKey) });
          input.addEventListener("input", () => {
            settings[key] = input.value.trim();
            this._debouncedSave();
          });
        }

        const verify = body.createEl("button", {
          cls: "pf-setup-verify",
          text: t("setup_library_save_sync"),
          attr: { type: "button" },
        }) as HTMLButtonElement;
        verify.disabled = running;
        verify.addEventListener("click", () =>
          this._applyLibraryConfiguration()
        );
      }
    }

    if (!libReady) {
      containerEl.createEl("p", {
        cls: "caption pf-setup-continue-hint",
        text: t("setup_library_continue_hint"),
      });
    }
    const nav = containerEl.createDiv({ cls: "pf-setup-nav" });
    renderActionButton(nav, {
      label: t("setup_nav_exit"),
      variant: "ghost",
      disabled: this._setupOperation === "running",
      onClick: () => this._goHome(),
    });
    renderActionButton(nav, {
      label: t("setup_nav_back"),
      variant: "secondary",
      disabled: this._setupOperation === "running",
      onClick: () => {
        this._setupFeedback = null;
        this._setupOpenStep = null;
        this._setupStage = 1;
        this.display();
      },
    });
    renderActionButton(nav, {
      label: t("setup_nav_continue"),
      disabled: !libReady || running,
      onClick: () => {
        this._setupFeedback = null;
        this._setupOpenStep = null;
        this._setupStage = 3;
        this.display();
      },
    });
  }

  /** #173 corrective: explicit, user-mediated SecretStorage → keyring
   *  migration.  Reads each known legacy id once, stores via `auth set
   *  --stdin`, verifies, then clears the old value. */
  private async _migrateLegacyCredentials(
    btn: HTMLButtonElement
  ): Promise<void> {
    if (process.env.PF_ENABLE_LEGACY_MIGRATION === "0") return;
    // Host responsibility: where the legacy SecretStorage value lives and
    // how to clear it.  Backend responsibility: the credential write goes
    // through the shared client — `{replace: false}` so a stale host copy
    // can never overwrite a live keyring value.
    const client = this.getClient();
    const deps = {
      writeCredential: (kind: "ocr" | "embedding", value: string) =>
        client.authSetSecret(kind, value, { replace: false }),
      verifyCredential: async (kind: "ocr" | "embedding"): Promise<boolean> => {
        if (typeof client.authStatusAll !== "function") return true;
        try {
          const st = await client.authStatusAll();
          if (st?.states?.[kind] === "configured") return true;
          return st?.[kind] === true;
        } catch {
          return false;
        }
      },
    };
    btn.disabled = true;
    const results: string[] = [];
    try {
      await this._collectLegacyMigrations(deps, results);
    } finally {
      // The button must always recover — even if the migration workflow
      // itself throws unexpectedly.
      btn.disabled = false;
    }
    if (results.length === 0) {
      pfNotify(this, t("migrate_none_found"));
    } else {
      results.forEach((line) => pfNotify(this, line, 6000));
    }
    this._refreshVectorDbCredentialStatus();
    this._refreshAllReadModels();
  }

  private async _collectLegacyMigrations(
    deps: {
      writeCredential: (
        kind: "ocr" | "embedding",
        value: string
      ) => Promise<boolean>;
      verifyCredential?: (kind: "ocr" | "embedding") => Promise<boolean>;
    },
    results: string[]
  ): Promise<void> {
    if (process.env.PF_ENABLE_LEGACY_MIGRATION === "0") return;
    for (const kind of ["ocr", "embedding"] as const) {
      const r = await migrateLegacySecret(
        kind,
        (
          this.app as unknown as {
            secretStorage?: {
              getSecret(id: string): Promise<string | null>;
              setSecret(id: string, s: string): Promise<void>;
            };
          }
        ).secretStorage,
        deps,
        // #173 corrective: real old embedding secrets live under the
        // profile-hashed v2 id computed from the current endpoint/model.
        {
          baseUrl: this.plugin.settings.vector_db_api_base ?? "",
          model: this.plugin.settings.vector_db_api_model ?? "",
        }
      );
      if (r.migrated.length) {
        results.push(
          t("migrate_secret_migrated_ok").replace("{kind}", kind.toUpperCase())
        );
      }
      for (const w of r.warnings) results.push(w);
    }
  }

  private _hydrateAllCredentialFlags(): void {
    const fn = (
      this.plugin as unknown as {
        syncCredentialFlagsFromKeyring?: () => Promise<boolean>;
      }
    )?.syncCredentialFlagsFromKeyring;
    if (typeof fn !== "function") return;
    void fn
      .call(this.plugin)
      .then((changed) => {
        if (changed) this.refreshIfOpen();
      })
      .catch(() => undefined);
  }

  private _refreshVectorDbCredentialStatus(): void {
    // #173/C1: presence comes from the credential authority (`auth status`),
    // never from SecretStorage or settings flags.
    const vp = this._getVaultBasePath();
    if (!vp) return;
    void this.getClient()
      .credentialAvailable("embedding")
      .then((available) => {
        if (available === this.plugin.settings._vector_db_configured) return;
        this.plugin.settings._vector_db_configured = available;
        void this.plugin.saveSettings();
      })
      .catch(() => undefined);
  }
  private _setVectorDbConfig(
    key:
      | "vector_db_api_base"
      | "vector_db_api_model"
      | "vector_db_provider_type"
      | "paddleocr_job_url"
      | "paddleocr_model",
    input: HTMLInputElement | HTMLSelectElement
  ): void {
    let value = input.value.trim();
    if (key === "vector_db_api_base" && value) {
      value = value.replace(/\/+$/, "").replace(/\/embeddings$/i, "");
      input.value = value;
    }
    const previous = String((this.plugin.settings as any)[key] ?? "");
    const cfg = this.plugin.settings;
    if (
      key.startsWith("vector_db_") &&
      (cfg.local_embedding_enabled ||
        cfg.vector_db_provider_type === "onnx_local")
    ) {
      const baseUrl =
        key === "vector_db_api_base" ? value : cfg.vector_db_api_base || "";
      const model =
        key === "vector_db_api_model" ? value : cfg.vector_db_api_model || "";
      void this._switchVector(
        {
          id: "custom",
          baseUrl: baseUrl.startsWith("local://") ? "" : baseUrl,
          model:
            !model ||
            (cfg.local_embedding_enabled && key !== "vector_db_api_model")
              ? "text-embedding-3-small"
              : model,
        },
        key === "vector_db_provider_type" ? value : "openai_sdk"
      ).then((ok) => {
        if (!ok) input.value = previous;
        else this.refreshIfOpen();
      });
      return;
    }
    void this.getClient()
      .configSet(key, value)
      .then(async () => {
        (this.plugin.settings as any)[key] = value;
        await this.plugin.saveSettings();
        this._refreshVectorDbCredentialStatus();
      })
      .catch((error) => {
        input.value = previous;
        pfNotify(
          this,
          t("settings_config_set_failed")
            .replace("{key}", key)
            .replace("{detail}", formatHumanError(error)),
          6000
        );
      });
  }

  private async _storeVectorDbCredential(value: string): Promise<boolean> {
    // #173/C1: durable secrets go to the credential authority via
    // `auth set embedding --stdin` — never SecretStorage, .env, or data.json.
    const saved = await this._authSetSecret("embedding", value);
    if (!saved.ok) {
      throw new SecretSaveError(
        saved.error || t("settings_save_failed"),
        saved.code
      );
    }
    this.plugin.settings._vector_db_configured = true;
    this.plugin.settings.vector_db_api_key = "";
    this.plugin.settings._migration_warnings = Array.isArray(
      this.plugin.settings._migration_warnings
    )
      ? this.plugin.settings._migration_warnings.filter(
          (key) => key !== "vector_db_api_key"
        )
      : [];
    await this.plugin.saveSettings();
    return true;
  }

  private async _storeSetupSecret(
    secretId: "paddleocr-api-key" | "vector-db-api-key",
    value: string
  ): Promise<boolean> {
    if (secretId === "vector-db-api-key")
      return this._storeVectorDbCredential(value);
    if (!value) return false;
    const saved = await this._authSetSecret("ocr", value);
    if (!saved.ok) {
      throw new SecretSaveError(
        saved.error || t("settings_save_failed"),
        saved.code
      );
    }
    this.plugin.settings._paddleocr_configured = true;
    this.plugin.settings.paddleocr_api_key = "";
    await this.plugin.saveSettings();
    return true;
  }

  /** #173/C1: `paperforge auth set <kind> --stdin` — the secret travels only
   *  via child stdin, never argv, env, files, or settings. Returns a
   *  structured result instead of swallowing the failure reason. */
  private async _authSetSecret(
    kind: "ocr" | "embedding" | "easyscholar" | "trans",
    value: string,
    _retriedMigration = false
  ): Promise<{ ok: boolean; error?: string; code?: string }> {
    if (!value) {
      return {
        ok: false,
        error: t("err_human_generic"),
        code: "empty_secret",
      };
    }
    // #173/C1: the secret travels only via the child stdin — the client
    // passes it through ExecuteOptions.stdin; never argv, env, files, or
    // settings. The transport owns the sanitized env.
    try {
      const ok = await this.getClient().authSetSecret(kind, value);
      if (ok) {
        const ws = this.app?.workspace as unknown as {
          trigger?: (name: string, payload?: unknown) => void;
        };
        try {
          ws?.trigger?.("paperforge:config-changed", {
            source: "secret",
            kind,
          });
        } catch {
          // Non-fatal
        }
      }
      return ok
        ? { ok: true }
        : { ok: false, error: t("settings_save_failed"), code: "save_false" };
    } catch (err) {
      const rawCode = String((err as { code?: unknown })?.code ?? "").trim();
      if (isConfigMigrationRequiredError(err)) {
        this._configMigrationRequired = true;
        if (!_retriedMigration) {
          const migrated = await this._tryAutoMigrateConfigOnce();
          if (migrated) {
            return await this._authSetSecret(kind, value, true);
          }
        }
        return {
          ok: false,
          error: formatHumanError(err),
          code: rawCode || "config.migration_required",
        };
      }
      return {
        ok: false,
        error: formatHumanError(err),
        ...(rawCode ? { code: rawCode } : {}),
      };
    }
  }

  private async _authDeleteSecret(
    kind: "ocr" | "embedding" | "easyscholar" | "trans"
  ): Promise<{ ok: boolean; error?: string; code?: string }> {
    try {
      const cli = this.getClient() as unknown as {
        authDeleteSecret?: (k: string) => Promise<boolean>;
        _executePfResult?: (argv: string[]) => Promise<unknown>;
        invalidateCache?: () => void;
      };
      if (typeof cli.authDeleteSecret === "function") {
        const ok = await cli.authDeleteSecret(kind);
        if (!ok) {
          return {
            ok: false,
            error: t("settings_save_failed"),
            code: "delete_false",
          };
        }
      } else if (typeof cli._executePfResult === "function") {
        await cli._executePfResult(["auth", "delete", kind, "--yes", "--json"]);
        cli.invalidateCache?.();
      }
      const ws = this.app?.workspace as unknown as {
        trigger?: (name: string, payload?: unknown) => void;
      };
      try {
        ws?.trigger?.("paperforge:config-changed", {
          source: "secret",
          kind,
          deleted: true,
        });
      } catch {
        // Non-fatal
      }
      return { ok: true };
    } catch (err) {
      const rawCode = String((err as { code?: unknown })?.code ?? "").trim();
      return {
        ok: false,
        error: formatHumanError(err),
        ...(rawCode ? { code: rawCode } : {}),
      };
    }
  }

  _renderSetupStageOptionals(containerEl: HTMLElement): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    new Setting(containerEl).setName(t("setup_optionals_title")).setHeading();
    containerEl.createEl("p", { text: t("setup_optionals_desc") });
    const optionals = [
      { id: "ocr", label: t("cc_module_ocr"), desc: t("setup_opt_ocr_desc") },
      {
        id: "memory",
        label: t("cc_module_memory"),
        desc: t("setup_opt_memory_desc"),
      },
      {
        id: "agent",
        label: t("cc_module_agent"),
        desc: t("setup_opt_agent_desc"),
      },
    ];
    const pendingSecretSaves: Array<() => Promise<boolean>> = [];
    for (const opt of optionals) {
      const row = containerEl.createDiv({
        cls: this._setupOptionals[opt.id]
          ? "pf-setup-optional is-checked"
          : "pf-setup-optional",
      });
      const head = row.createDiv({ cls: "pf-setup-optional-head" });
      const copy = head.createDiv({ cls: "pf-setup-optional-copy" });
      copy.createEl("label", {
        attr: { for: "pf-setup-opt-" + opt.id },
        text: opt.label,
        cls: "pf-setup-optional-label",
      });
      copy.createEl("div", {
        text: opt.desc,
        cls: "pf-setup-optional-desc",
      });
      const checkbox = head.createEl("input", {
        cls: "pf-switch",
        attr: { type: "checkbox", id: "pf-setup-opt-" + opt.id },
      }) as HTMLInputElement;
      checkbox.checked = this._setupOptionals[opt.id];
      checkbox.addEventListener("change", () => {
        this._setupOptionals[opt.id] = checkbox.checked;
        this.display();
      });
      const agentPresence =
        opt.id === "agent" ? this._getEffectiveAgentPresence() : null;
      const configured =
        opt.id === "ocr"
          ? !!this.plugin.settings._paddleocr_configured
          : opt.id === "memory"
            ? !!this.plugin.settings._vector_db_configured
            : agentPresence?.state === "connected" ||
              agentPresence?.state === "ready";
      // The chip states what the user must do next, not just "configured":
      // a green "not configured" reads as done and is why people skip it.
      const needsSecret = opt.id === "ocr" || opt.id === "memory";
      const agentStateCls =
        agentPresence?.state === "ready" ||
        agentPresence?.state === "connected" ||
        (agentPresence?.state === "configured_idle" &&
          Boolean(agentPresence?.has_connected_before))
          ? "pf-setup-optional-state--ok"
          : agentPresence?.state === "configured_idle"
            ? "pf-setup-optional-state--info"
            : "pf-setup-optional-state--neutral";
      const status = copy.createEl("span", {
        cls:
          "pf-setup-optional-state " +
          (opt.id === "agent"
            ? agentStateCls
            : needsSecret && !configured
              ? "pf-setup-optional-state--warn"
              : "pf-setup-optional-state--ok"),
        text:
          opt.id === "agent" && agentPresence
            ? this._formatAgentPresenceBadgeText(agentPresence, false)
            : configured
              ? t("config_configured")
              : t("setup_optional_needs_key"),
        attr:
          opt.id === "agent" && agentPresence
            ? {
                "data-pf-testid": "setup-optional-agent-state",
                "data-agent-state": agentPresence.state,
              }
            : undefined,
      });
      if (!checkbox.checked) continue;

      const config = row.createDiv({ cls: "pf-setup-optional-config" });
      if (opt.id === "ocr") {
        config.createEl("label", { text: t("field_paddleocr") });
        config.createEl("p", {
          cls: "caption",
          text: t("setup_optional_ocr_key_hint"),
        });
        config.createEl("p", {
          cls: "caption",
          text: t("ocr_privacy_warning"),
        });
        const key = config.createEl("input", {
          cls: "pf-setup-input",
          attr: {
            type: "password",
            autocomplete: "off",
            placeholder: this.plugin.settings._paddleocr_configured
              ? "••••"
              : t("field_paddleocr"),
          },
        }) as HTMLInputElement;
        const ocrAdv = config.createEl("details", {
          cls: "pf-adv-inline-details",
        });
        ocrAdv.createEl("summary", {
          text: t("settings_ocr_adv_endpoint"),
        });
        ocrAdv.createEl("label", {
          text: t("ocr_job_url_label") || "PaddleOCR Job URL",
        });
        const jobUrl = ocrAdv.createEl("input", {
          cls: "pf-setup-ocr-extra-input",
          attr: {
            type: "text",
            placeholder:
              this.plugin.settings.paddleocr_job_url ||
              "https://paddleocr.aistudio-app.com/api/v2/ocr/jobs",
          },
        }) as HTMLInputElement;
        jobUrl.value = this.plugin.settings.paddleocr_job_url || "";
        jobUrl.addEventListener("change", () => {
          this._setVectorDbConfig("paddleocr_job_url", jobUrl);
        });
        ocrAdv.createEl("label", {
          text: t("ocr_model_label") || "PaddleOCR Model",
        });
        const ocrModel = ocrAdv.createEl("input", {
          cls: "pf-setup-ocr-extra-input",
          attr: {
            type: "text",
            placeholder:
              this.plugin.settings.paddleocr_model || "PaddleOCR-VL-1.6",
          },
        }) as HTMLInputElement;
        ocrModel.value = this.plugin.settings.paddleocr_model || "";
        ocrModel.addEventListener("change", () => {
          this._setVectorDbConfig("paddleocr_model", ocrModel);
        });
        const commitOcrKey = async () => {
          const val = key.value.trim();
          if (!val) return true;
          const saved = await this._storeSetupSecret(
            "paddleocr-api-key",
            val
          ).catch(() => false);
          status.setText(
            saved
              ? t("credential_saved_untested")
              : t("setup_optional_save_failed")
          );
          if (saved && key.value.trim() === val) key.value = "";
          return saved && !key.value.trim();
        };
        pendingSecretSaves.push(commitOcrKey);
        const ocrSaveFooter = config.createDiv({
          cls: "pf-setup-optional-footer pf-test-conn-row",
        });
        const save = ocrSaveFooter.createEl("button", {
          cls: "pf-setup-verify",
          text: t("config_save"),
          attr: { type: "button" },
        });
        const testOcrBtn = ocrSaveFooter.createEl("button", {
          cls: "pf-btn pf-btn-secondary",
          text: t("settings_ocr_save_test_btn"),
          attr: { type: "button" },
        });
        const testOcrMsg = ocrSaveFooter.createEl("span", {
          cls: "pf-test-conn-status",
        });
        save.addEventListener("click", () => {
          void commitOcrKey();
        });
        testOcrBtn.addEventListener("click", () => {
          const isZhNow = getActiveLang(this.app) === "zh";
          testOcrBtn.disabled = true;
          testOcrMsg.textContent = t("settings_testing");
          void commitOcrKey()
            .then((saved) => {
              if (!saved) throw new Error(t("setup_optional_save_failed"));
              return this.getClient().ocrTestConnection();
            })
            .then((res) => {
              if (res?.passed) {
                testOcrMsg.className = "pf-test-conn-status is-ok";
                testOcrMsg.textContent = "✓ " + t("settings_ocr_test_ok");
              } else {
                testOcrMsg.className = "pf-test-conn-status is-err";
                testOcrMsg.textContent =
                  "✗ " +
                  (res?.error
                    ? formatProviderConnectionError(res.error, "ocr", isZhNow)
                    : t("settings_ocr_test_verify_failed"));
              }
            })
            .catch((err) => {
              testOcrMsg.className = "pf-test-conn-status is-err";
              testOcrMsg.textContent =
                "✗ " +
                formatProviderConnectionError(
                  String(err?.message || err),
                  "ocr",
                  isZhNow
                );
            })
            .finally(() => {
              testOcrBtn.disabled = false;
            });
        });
      } else if (opt.id === "memory") {
        config.createEl("label", {
          text: t("settings_embed_select_provider"),
        });
        const presetSelect = config.createEl("select", {
          cls: "pf-setup-select",
        }) as HTMLSelectElement;
        const matchedPreset = matchEmbeddingPresetId(
          this.plugin.settings.vector_db_api_base || "",
          this.plugin.settings.vector_db_api_model || ""
        );
        const isZhOpt = getActiveLang(this.app) === "zh";
        for (const p of EMBEDDING_PRESETS) {
          const o = presetSelect.createEl("option", {
            text: isZhOpt ? p.labelZh : p.labelEn,
            attr: { value: p.id },
          }) as HTMLOptionElement;
          o.selected = p.id === matchedPreset;
        }
        const keySection = config.createDiv({ cls: "pf-stage3-cloud-key" });
        keySection.createEl("label", { text: t("feat_openai_key") });
        keySection.createEl("p", {
          cls: "caption",
          text: t("setup_optional_embedding_key_hint"),
        });
        const key = keySection.createEl("input", {
          cls: "pf-setup-input",
          attr: {
            type: "password",
            autocomplete: "off",
            placeholder: this.plugin.settings._vector_db_configured
              ? "••••"
              : "sk-...",
          },
        }) as HTMLInputElement;
        const localFreeNote = config.createEl("p", {
          cls: "caption pf-is-hidden",
          text: isZhOpt
            ? "✓ 本地离线模型无需 API 密钥，完全免费。"
            : "✓ Local offline model requires no API key and has no cloud cost.",
        });
        const syncStage3KeyVisibility = (presetId: string) => {
          const isLocal = presetId === "local_onnx" || presetId === "ollama";
          keySection.classList.toggle("pf-is-hidden", isLocal);
          localFreeNote.classList.toggle("pf-is-hidden", !isLocal);
        };
        syncStage3KeyVisibility(matchedPreset);
        const memAdv = config.createEl("details", {
          cls: "pf-adv-inline-details",
        });
        memAdv.createEl("summary", {
          text: t("settings_embed_adv_custom"),
        });
        memAdv.createEl("label", { text: t("feat_api_model") });
        const model = memAdv.createEl("input", {
          cls: "pf-setup-input",
          attr: {
            type: "text",
            placeholder:
              this.plugin.settings.vector_db_api_model ||
              "text-embedding-3-small",
          },
        }) as HTMLInputElement;
        model.addEventListener("change", () => {
          this._setVectorDbConfig("vector_db_api_model", model);
        });
        memAdv.createEl("label", { text: t("feat_api_base_url") });
        const base = memAdv.createEl("input", {
          cls: "pf-setup-input",
          attr: {
            type: "text",
            placeholder:
              this.plugin.settings.vector_db_api_base ||
              "https://api.openai.com/v1",
          },
        }) as HTMLInputElement;
        base.addEventListener("change", () => {
          this._setVectorDbConfig("vector_db_api_base", base);
        });
        memAdv.createEl("label", {
          text: t("mem_provider_type_label") || "API Client Mode",
        });
        const ptype = memAdv.createEl("select", {
          cls: "pf-setup-select",
        }) as HTMLSelectElement;
        for (const [val, label] of [
          [
            "openai_sdk",
            isZhOpt ? "标准模式（推荐）" : "Standard (Recommended)",
          ],
          [
            "requests",
            isZhOpt
              ? "兼容直连（适合代理/中转）"
              : "Direct HTTP (for proxies / gateways)",
          ],
        ]) {
          const option = ptype.createEl("option", {
            text: label,
            attr: { value: val },
          }) as HTMLOptionElement;
          option.selected =
            (this.plugin.settings.vector_db_provider_type || "openai_sdk") ===
            val;
        }
        ptype.addEventListener("change", () => {
          this._setVectorDbConfig("vector_db_provider_type", ptype);
        });
        presetSelect.addEventListener("change", () => {
          void (async () => {
            syncStage3KeyVisibility(presetSelect.value);
            const picked = EMBEDDING_PRESETS.find(
              (p) => p.id === presetSelect.value
            );
            if (!picked || picked.id === "custom") return;
            if (!(await this._switchVector(picked))) {
              presetSelect.value = matchEmbeddingPresetId(
                base.value,
                model.value
              );
              syncStage3KeyVisibility(presetSelect.value);
              return;
            }
            model.value = picked.model;
            base.value = picked.baseUrl;
          })();
        });
        const commitMemKey = async () => {
          const val = key.value.trim();
          if (!val) return true;
          const saved = await this._storeSetupSecret(
            "vector-db-api-key",
            val
          ).catch(() => false);
          status.setText(
            saved
              ? t("credential_saved_untested")
              : t("setup_optional_save_failed")
          );
          if (saved && key.value.trim() === val) key.value = "";
          return saved && !key.value.trim();
        };
        pendingSecretSaves.push(commitMemKey);
        const memSaveFooter = config.createDiv({
          cls: "pf-setup-optional-footer pf-test-conn-row",
        });
        const save = memSaveFooter.createEl("button", {
          cls: "pf-setup-verify",
          text: t("config_save"),
          attr: { type: "button" },
        });
        const testMemBtn = memSaveFooter.createEl("button", {
          cls: "pf-btn pf-btn-secondary",
          text: t("settings_embed_save_test_btn"),
          attr: { type: "button" },
        });
        const testMemMsg = memSaveFooter.createEl("span", {
          cls: "pf-test-conn-status",
        });
        save.addEventListener("click", () => {
          void commitMemKey();
        });
        testMemBtn.addEventListener("click", () => {
          const isZhNow = getActiveLang(this.app) === "zh";
          testMemBtn.disabled = true;
          testMemMsg.textContent = t("settings_probing");
          void commitMemKey()
            .then((saved) => {
              if (!saved) throw new Error(t("setup_optional_save_failed"));
              return this.getClient().embedTestConnection();
            })
            .then((res) => {
              testMemMsg.className = "pf-test-conn-status is-ok";
              testMemMsg.textContent =
                "✓ " +
                t("settings_embed_connected")
                  .replace("{model}", String(res.model))
                  .replace("{dim}", String(res.dimension))
                  .replace("{ms}", String(res.latency_ms));
            })
            .catch((err) => {
              testMemMsg.className = "pf-test-conn-status is-err";
              testMemMsg.textContent =
                "✗ " +
                formatProviderConnectionError(
                  String(err?.message || err),
                  "embed",
                  isZhNow
                );
            })
            .finally(() => {
              testMemBtn.disabled = false;
            });
        });
      } else {
        const isZhOpt = (
          this.plugin.settings.language || langFromApp(this.app)
        ).startsWith("zh");
        const vaultBase = this._getVaultBasePath();
        this._renderAgentOnboardingBox(config, vaultBase, "claude", isZhOpt);
        config.createEl("p", {
          cls: "caption",
          text: t("agent_external_cli_hint"),
        });
      }
    }
    const nav = containerEl.createDiv({ cls: "pf-setup-nav" });
    renderActionButton(nav, {
      label: t("setup_nav_exit"),
      variant: "ghost",
      onClick: () => this._goHome(),
    });
    renderActionButton(nav, {
      label: t("setup_nav_back"),
      variant: "secondary",
      onClick: () => {
        this._setupStage = 2;
        this.display();
      },
    });
    renderActionButton(nav, {
      label: t("setup_nav_continue"),
      onClick: () => {
        void Promise.all(pendingSecretSaves.map((fn) => fn())).then((saved) => {
          if (saved.every(Boolean)) this._refreshSetupReadiness();
        });
      },
    });
  }

  private _refreshSetupReadiness(): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    this._setupStage = 4;
    for (const mod of ["installation", "library"] as const) {
      this._attemptedProbes.add(mod);
      this._probeModule(mod);
    }
    this.display();
  }

  _renderSetupStageReview(containerEl: HTMLElement): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    new Setting(containerEl).setName(t("setup_review_title")).setHeading();
    const foundation = this._capabilityState?.installation;
    const library = this._capabilityState?.library;
    const foundationReady = foundation?.user_state === "ready";
    const libraryReady = library?.user_state === "ready";
    const checking =
      foundation?.user_state === "checking" ||
      library?.user_state === "checking";
    containerEl.createEl("p", {
      text: foundationReady
        ? t("setup_ready")
        : checking
          ? t("setup_review_checking")
          : t("cc_consequence_setup_required"),
      cls: foundationReady ? "pf-setup-ok" : "pf-setup-warn",
    });
    containerEl.createEl("p", {
      text: libraryReady
        ? t("setup_library_ready")
        : checking
          ? t("setup_review_checking")
          : t("cc_consequence_setup_required"),
      cls: libraryReady ? "pf-setup-ok" : "pf-setup-warn",
    });
    const selected = Object.entries(this._setupOptionals)
      .filter(([, enabled]) => enabled)
      .map(([module]) => this._getUserModuleName(module));
    containerEl.createEl("p", {
      text:
        selected.length > 0
          ? t("setup_review_selected") + selected.join(", ")
          : t("setup_no_optionals"),
    });
    if (foundationReady && libraryReady) {
      // Post-sync landing: the wizard is over, but the first thing the user
      // needs is the data itself — real imported/PDF counts and a read
      // action. Optional indexing (OCR/embedding) is not a prerequisite.
      const facts = this._libraryLandingFacts();
      const dataCard = containerEl.createDiv({
        cls: "pf-setup-first-index-card",
        attr: { "data-pf-testid": "setup-data-card" },
      });
      dataCard.createEl("div", {
        cls: "pf-setup-first-index-title",
        text: t("setup_data_title"),
      });
      const countsText =
        facts.imported !== null &&
        facts.pdfReadable !== null &&
        facts.pdfMissing !== null
          ? t("setup_data_counts")
              .replace("{imported}", String(facts.imported))
              .replace("{pdf}", String(facts.pdfReadable))
              .replace("{missing}", String(facts.pdfMissing))
          : facts.imported !== null
            ? t("setup_data_counts_partial").replace(
                "{imported}",
                String(facts.imported)
              )
            : null;
      dataCard.createEl("p", {
        cls: "pf-setup-first-index-desc",
        text: countsText
          ? `${countsText} ${t("setup_data_body")}`
          : t("setup_data_body"),
      });
      const actions = dataCard.createDiv({ cls: "pf-setup-nav" });
      renderActionButton(actions, {
        label: t("dt_btn_open_library"),
        onClick: () => {
          const host = this.plugin as unknown as {
            openLiteratureBase?: () => Promise<void>;
          };
          void host.openLiteratureBase?.();
        },
      });
      if (facts.firstPdfKey) {
        renderActionButton(actions, {
          label: t("setup_data_open_first_pdf"),
          variant: "secondary",
          onClick: () => {
            const host = this.plugin as unknown as {
              openPaperSplitReading?: (key: string) => Promise<void>;
            };
            void host.openPaperSplitReading?.(facts.firstPdfKey as string);
          },
        });
      }
    }
    const nav = containerEl.createDiv({ cls: "pf-setup-nav" });
    renderActionButton(nav, {
      label: t("setup_nav_exit"),
      variant: "ghost",
      onClick: () => this._goHome(),
    });
    renderActionButton(nav, {
      label: t("setup_nav_back"),
      variant: "secondary",
      onClick: () => {
        this._setupStage = 3;
        this.display();
      },
    });
    if (!foundationReady || !libraryReady) {
      renderActionButton(nav, {
        label: t("setup_review_recheck"),
        variant: "secondary",
        disabled: checking,
        onClick: () => this._refreshSetupReadiness(),
      });
    }
    renderActionButton(nav, {
      label: t("setup_nav_complete"),
      disabled: !foundationReady || !libraryReady,
      onClick: () => this._completeSetup(),
    });
    if (!foundationReady || !libraryReady) {
      containerEl.createEl("p", {
        text: checking
          ? t("setup_review_checking")
          : t("setup_incomplete_warn"),
        cls: "pf-setup-warn",
      });
    }
  }

  /** #87: Complete setup — persist and transition to normal operation. */
  _completeSetup(): void {
    if (process.env.PF_INCLUDE_GALLERY === "0") return;
    this.plugin.settings._setup_complete = true;
    this.plugin.saveSettings().then(() => this.display());
  }

  _restoreNavMemory(): void {
    // An explicit navigation (module card, deep link) always wins over the
    // restored position — `_handleCardNavigation` sets a focus target
    // before the first `display()`.
    if (this._focusTargetId) return;
    const saved = this.plugin.settings._navMemory as
      | { destination?: string; module?: string }
      | undefined;
    const destination = saved?.destination;
    if (!destination || !CC_NAV_DESTINATIONS.includes(destination)) return;
    if (destination === "module-detail") {
      const mod = saved?.module;
      if (!mod || !CC_NAV_MODULES.includes(mod)) return;
      this.activeTab = "module-detail";
      this._selectedDetailModule = mod;
      this._navMemory = { destination, module: mod };
    } else {
      this.activeTab = destination;
      this._navMemory = { destination };
    }
    // Genuine session restore: never restore drafts/scroll/focus/disclosure.
    this._focusTargetId = null;
    this._detailReturn = null;
    this._setupView = "overview";
  }

  private _runV21Cleanups(): void {
    const fns = this._v21CleanupFns.splice(0);
    for (const fn of fns) {
      try {
        fn();
      } catch {
        // Non-fatal cleanup guard
      }
    }
  }

  /** RC UX Seam P1: closing Settings ends the session — the next open must
   * resume the Setup Journey at the stage the user left. */
  hide(): void {
    this._isOpen = false;
    this._invalidateSettingsCache();
    this._expressAiDraftKeys = { ocr: "", embed: "", easyscholar: "" };
    this._runV21Cleanups();
    this._cancelScheduledDisplay();
    this._storageSnapshotCache = null;
    this._storageSnapshotInflight = null;
    this._storageExplorerHandle?.destroy();
    this._storageExplorerHandle = null;
    this._ocrUpgradesCheckedThisOpen = false;
    this._ocrConflictAutoRefreshedThisOpen = false;
    this._agentPresenceProbedThisSession = false;
    if (this._agentPresenceWsRef) {
      const ws = (
        this.app as unknown as {
          workspace?: {
            offref?: (ref: unknown) => void;
            off?: (ev: string, ref: unknown) => void;
          };
        }
      )?.workspace;
      if (typeof ws?.offref === "function") {
        ws.offref(this._agentPresenceWsRef);
      } else if (typeof ws?.off === "function") {
        ws.off("paperforge:agent-presence-changed", this._agentPresenceWsRef);
      }
      this._agentPresenceWsRef = null;
    }
    // Keep _setupJourneyDismissedForSession for the current Obsidian session so
    // clicking "稍后配置，先逛逛" stays dismissed across Settings close/reopen
    // unless the user explicitly re-opens the Setup Wizard.
    this._setupJourneyExplicitlyOpened = false;
    this._expressKernelProbed = false;
    this._attemptedProbes.delete("help");
    if (this._saveTimeout) {
      clearTimeout(this._saveTimeout);
      this._saveTimeout = null;
    }
    if (this._localEmbedPollTimer) {
      clearInterval(this._localEmbedPollTimer);
      this._localEmbedPollTimer = null;
    }
    this._localEmbedRefresh = null;
    ++this._localEmbedCardGen;
    if (this._liveActivityTimer) {
      clearInterval(this._liveActivityTimer);
      this._liveActivityTimer = null;
    }
    if (this._backgroundReadModelsTimer) {
      clearTimeout(this._backgroundReadModelsTimer);
      this._backgroundReadModelsTimer = null;
    }
    this._liveElapsedEl = null;
    this._liveElapsedStartedAt = null;
    if (this._runtimeStatusWatchdog) {
      clearTimeout(this._runtimeStatusWatchdog);
      this._runtimeStatusWatchdog = null;
    }
    super.hide();
  }
}
