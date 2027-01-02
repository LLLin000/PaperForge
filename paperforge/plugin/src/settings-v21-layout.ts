/**
 * PaperForge 2.1.0 — Minimalist Hairline Settings Layout (6 Flat Tabs)
 *
 * Strictly aligned 1:1 with canonical SDK config fields in
 * `crates/paperforge-daemon/src/config_ops.rs` & `tool_bridges.rs`.
 * ZERO fake/ghost toggles. ZERO card-in-card nesting.
 * All errors routed cleanly through `resolveUiReaction` (no double-toasts,
 * save-stage strictly separated from test-stage).
 */

import {
  formatAgentClientName,
  isSyntheticAgentClient,
  type AgentPresenceSnapshotDto,
  type KernelStateDto,
  type NativeFetchDiagnosticsDto,
  type NativeFetchSchoolDto,
  type PaperForgeClient,
} from "./client/paperforge-client";
import type { PaperForgeSettings } from "./constants";
import { getActiveLang, t } from "./i18n";
import { ensureCompanionBinaryById } from "./services/companion-bins";
import { resolveUiReaction } from "./services/ui-reaction-registry";
import {
  EMBEDDING_PRESETS,
  PROVIDER_BASE_URLS,
  PROVIDER_KEY_URLS,
} from "./views/domain-preview";

const CUSTOM_MODEL_OPTION_VALUE = "__custom__";

export type V21SettingsTabId =
  | "overview"
  | "zotero"
  | "ocr_embed"
  | "reading_trans"
  | "fetch"
  | "kernel_storage";

export interface V21TabDescriptor {
  id: V21SettingsTabId;
  labelZh: string;
  labelEn: string;
}

export const V21_SETTINGS_TABS: readonly V21TabDescriptor[] = [
  { id: "overview", labelZh: "概览", labelEn: "Overview" },
  { id: "zotero", labelZh: "Zotero", labelEn: "Zotero" },
  { id: "ocr_embed", labelZh: "解析与检索", labelEn: "OCR & Search" },
  { id: "reading_trans", labelZh: "阅读与翻译", labelEn: "Reading & Trans" },
  { id: "fetch", labelZh: "抓取", labelEn: "Fetch" },
  {
    id: "kernel_storage",
    labelZh: "存储与维护",
    labelEn: "Storage & Maintenance",
  },
];

export const V21_TAB_IDS: readonly string[] = V21_SETTINGS_TABS.map(
  (t) => t.id
);

export type OcrProviderId = "paddleocr" | "mineru" | "native_pdf";
export type MineruOcrModeId = "auto" | "txt" | "ocr";
export type VectorProviderTypeId = "onnx_local" | "openai_sdk" | "requests";
export type TransDefaultViewId = "original" | "translated" | "side_by_side";
export type ZoteroSourceModeId = "sqlite" | "bbt";
export type DomainModeId = "per_collection" | "unified";
export type JournalMetricsModeId = "auto" | "easyscholar" | "local_only";

export const HIGHLIGHT_SWATCHES = [
  { id: "yellow", labelZh: "黄", labelEn: "Yellow" },
  { id: "green", labelZh: "绿", labelEn: "Green" },
  { id: "blue", labelZh: "蓝", labelEn: "Blue" },
  { id: "pink", labelZh: "粉", labelEn: "Pink" },
  { id: "purple", labelZh: "紫", labelEn: "Purple" },
] as const;

export const PF_OBSIDIAN_IGNORE_PATTERNS = [
  "Resources/.*/(ocr|derived|json|structure|tables|figures)/",
  "Resources/.*/fulltext\\.md$",
  "Resources/.*/blocks\\..*\\.jsonl$",
  "Resources/.*/annotations\\.jsonl$",
] as const;

export interface ProviderPreset {
  id: string;
  labelZh: string;
  labelEn: string;
  baseUrl: string;
  model: string;
  keyUrl: string;
  keyOptional?: boolean;
}

const U_SF = PROVIDER_BASE_URLS.siliconflow;
const U_DS = PROVIDER_BASE_URLS.dashscope;
const U_ZP = PROVIDER_BASE_URLS.zhipu;
const U_OA = PROVIDER_BASE_URLS.openai;
const K_SF = PROVIDER_KEY_URLS.siliconflow;
const K_DS = PROVIDER_KEY_URLS.dashscope;
const K_ZP = PROVIDER_KEY_URLS.zhipu;
const K_OA = PROVIDER_KEY_URLS.openai;

export const TRANS_PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "deepseek",
    labelZh: "DeepSeek",
    labelEn: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    keyUrl: "https://platform.deepseek.com/api_keys",
  },
  {
    id: "siliconflow",
    labelZh: "硅基流动",
    labelEn: "SiliconFlow",
    baseUrl: U_SF,
    model: "deepseek-ai/DeepSeek-V3",
    keyUrl: K_SF,
  },
  {
    id: "dashscope",
    labelZh: "阿里云百炼",
    labelEn: "DashScope",
    baseUrl: U_DS,
    model: "qwen-plus",
    keyUrl: K_DS,
  },
  {
    id: "zhipu",
    labelZh: "智谱 GLM",
    labelEn: "Zhipu GLM",
    baseUrl: U_ZP,
    model: "glm-4-flash",
    keyUrl: K_ZP,
  },
  {
    id: "openai",
    labelZh: "OpenAI",
    labelEn: "OpenAI",
    baseUrl: U_OA,
    model: "gpt-4o-mini",
    keyUrl: K_OA,
  },
  {
    id: "openrouter",
    labelZh: "OpenRouter",
    labelEn: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "deepseek/deepseek-chat",
    keyUrl: "https://openrouter.ai/keys",
  },
  {
    id: "custom",
    labelZh: "自定义 / Ollama",
    labelEn: "Custom / Ollama",
    baseUrl: "",
    model: "",
    keyUrl: "",
    keyOptional: true,
  },
];

const V21_EMBED_PRESET_IDS = [
  "siliconflow",
  "dashscope",
  "zhipu",
  "openai",
  "custom",
] as const;

export const EMBED_PROVIDER_PRESETS: readonly ProviderPreset[] =
  V21_EMBED_PRESET_IDS.map((pid) => {
    const src = EMBEDDING_PRESETS.find((p) => p.id === pid);
    if (pid === "custom" || !src) {
      return {
        id: "custom",
        labelZh: "自定义 / Ollama",
        labelEn: "Custom / Ollama",
        baseUrl: "",
        model: "",
        keyUrl: "",
        keyOptional: true,
      };
    }
    return {
      id: src.id,
      labelZh: src.shortLabelZh.replace(/\s*·\s*推荐$/, ""),
      labelEn: src.shortLabelEn.replace(/\s*·\s*Recommended$/, ""),
      baseUrl: src.baseUrl,
      model: src.model,
      keyUrl: src.signupUrl ?? "",
    };
  });

export const FONT_PRESETS = [
  { id: "medium_serif", labelZh: "书刊中宋", labelEn: "Zhongsong" },
  { id: "editorial_serif", labelZh: "思源宋体", labelEn: "Noto Serif" },
  { id: "classic_song", labelZh: "传统宋体", labelEn: "SimSun" },
  { id: "modern_sans", labelZh: "现代等线", labelEn: "DengXian" },
] as const;

interface PublisherKeyFieldDef {
  readonly field: string;
  readonly flag: "openalex" | "elsevier" | "wiley" | "springer";
  readonly label: string;
  readonly url: string;
  readonly tooltipZh?: string;
  readonly tooltipEn?: string;
}

const PUBLISHER_KEY_FIELDS: readonly PublisherKeyFieldDef[] = [
  {
    field: "openalex_api_key",
    flag: "openalex",
    label: "OpenAlex",
    url: "https://openalex.org/settings/api",
  },
  {
    field: "elsevier_api_key",
    flag: "elsevier",
    label: "Elsevier",
    url: "https://dev.elsevier.com/",
  },
  {
    field: "wiley_tdm_token",
    flag: "wiley",
    label: "Wiley",
    url: "https://onlinelibrary.wiley.com/library-info/resources/text-and-datamining",
  },
  {
    field: "springer_api_key",
    flag: "springer",
    label: "Springer",
    url: "https://dev.springernature.com/",
    tooltipZh: "支持免费 Open Access API 与 Full Text API（自动双端点兼容）",
    tooltipEn:
      "Supports free Open Access API and Full Text API (automatic dual-endpoint fallback)",
  },
];

const KEY_URLS = {
  paddleocr: "https://aistudio.baidu.com/account/accessToken",
  mineru: "https://mineru.net/apiManage/token",
  easyscholar: "https://www.easyscholar.cc/console/user/open",
} as const;

const CUSTOM_OLLAMA_PLACEHOLDER_ZH = "http://127.0.0.1:11434/v1 · 免密钥可留空";
const CUSTOM_OLLAMA_PLACEHOLDER_EN = "http://127.0.0.1:11434/v1 · key optional";

export const AGENT_LABELS: Record<string, string> = {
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

/** Optional live companion status read safely from daemon RPCs. */
interface CompanionStatusSnapshot {
  available: boolean;
  program?: string | null;
  chrome_session_ready?: boolean;
}

/** Collection entry returned by `native.zotero.collections` or Zotero detect. */
export interface V21ZoteroCollectionItem {
  key: string;
  name: string;
  path?: string;
  parent_key?: string;
  item_count?: number;
  count?: number;
  paper_count?: number;
  top_level?: boolean;
}

/** Host adapter decoupling `settings-v21-layout.ts` from `PaperForgeSettingTab` internals. */
export interface V21SettingsHost {
  isZh: boolean;
  version: string;
  settings: PaperForgeSettings;
  getClient: () => PaperForgeClient | null;
  saveSettings: () => Promise<void>;
  refresh: () => void;
  setActiveTab: (tab: V21SettingsTabId) => void;
  /** Read Zotero collections detected by host cache (fallback when RPC unavailable). */
  getCachedCollections: () => V21ZoteroCollectionItem[];
  /** Read unified org_ops managed inbox state (pf-inbox / escalated PF-INBOX). */
  getInboxState?: () =>
    | import("./client/paperforge-client").InboxEngineStateDto
    | null;
  /** Trigger Zotero directory auto-detect / rescan. */
  rescanZotero: () => void;
  /** Pick folder path via native dialog if supported. */
  pickFolder: (anchor: HTMLElement) => Promise<string | null>;
  /** Apply Zotero scope + run sync via existing host flow. */
  applyLibraryAndSync: () => void;
  /** Run manual Zotero sync. */
  runManualSync: () => void;
  /** Store OS keyring secret safely via stdin (never argv / data.json). */
  authSetSecret: (
    kind: "ocr" | "embedding" | "easyscholar" | "trans",
    value: string
  ) => Promise<{ ok: boolean; error?: string; code?: string }>;
  /** Delete / clear OS keyring secret cleanly. */
  authDeleteSecret?: (
    kind: "ocr" | "embedding" | "easyscholar" | "trans"
  ) => Promise<{ ok: boolean; error?: string; code?: string }>;
  /** Register a cleanup callback invoked on tab switch, re-render, or Settings hide. */
  registerCleanup?: (fn: () => void) => void;
  /** Render existing Control Center overview body (preserves decision tree & quick filter). */
  renderOverviewBody: (el: HTMLElement) => void;
  /** Render existing Appearance controls (preserves exact appearance testids & rollback). */
  renderAppearanceBody: (el: HTMLElement) => void;
  /** Render existing Storage Explorer body (`.pf-storage-tab`). */
  renderStorageBody: (el: HTMLElement) => void;
  /** Optional unified state-driven Vault Health panel (`FS-2026-008C`). */
  renderVaultHealthBody?: (el: HTMLElement) => void;
  /** Render optional Help / Release Notes / Support diagnostics body. */
  renderHelpBody: (el: HTMLElement) => void;
  /** Copy redacted diagnostic bundle. */
  copyDiagnostic: () => void;
  /** Open upgrade modal if available. */
  openUpgradeModal?: () => void;
  /** Check if a legacy upgrade is pending. */
  hasPendingUpgrade?: () => boolean;
  /** Optional cached agent platform choices. */
  getAgentPlatformChoices: () => string[];
  /** Optional agent presence label. */
  getAgentPresenceLabel: () => { label: string; tone: "ok" | "warn" | "idle" };
  /** Optional structured agent presence snapshot. */
  getAgentPresenceSnapshot?: () => AgentPresenceSnapshotDto;
  /** Optional on-demand companion binary installer (`embed | ocr | fetch | trans`). */
  installCompanionBinary?: (
    id: "embed" | "ocr" | "fetch" | "trans"
  ) => Promise<string | null>;
  /** Trigger rebuild vector index. */
  rebuildVectorIndex?: () => Promise<{ ok: boolean; message: string }>;
  /** Append PaperForge OCR machine-file ignore filters into `.obsidian/app.json`. */
  optimizeObsidianIgnore?: (
    patterns: readonly string[]
  ) => Promise<{ ok: boolean; added: number; total: number; error?: string }>;
  /** Cached daemon kernel state (may be null on cold open). */
  getKernelState: () => KernelStateDto | null;
  /** Persist fetched kernel state onto host cache. */
  setKernelState: (next: KernelStateDto | null) => void;
  /** Test connection helper (for OCR / Embed test buttons). */
  formatConnectionError: (raw: string, kind: "ocr" | "embed") => string;
  /** Check whether a migration banner is currently active. */
  isConfigMigrationRequired: () => boolean;
  /** Optional check whether paperforge.json exists in the vault yet. */
  isVaultInitialized?: () => boolean;
  /** Optional live sync/setup status for inline feedback in V2.1 Zotero tab. */
  getLibrarySyncState?: () => {
    operation: "idle" | "running" | "failed";
    phase: string;
    feedback: string | null;
    detail: string | null;
  };
  /** Populate host Zotero detect cache when V2.1 Zotero tab loads collections. */
  recordDetectedCollections?: (
    zoteroDir: string | undefined,
    cols: V21ZoteroCollectionItem[]
  ) => void;
  /** Optional directory associated with host.getCachedCollections(). */
  getCachedCollectionsDir?: () => string;
  /** Optional Fetch Tab intro notice slot (quiet 1-line intro). */
  mountFetchIntro?: (el: HTMLElement) => void;
  /** Optional Quick Guide modal opener for quiet inline row links. */
  openQuickGuide?: (tab: "ocr" | "fetch" | "troubleshoot" | "start") => void;
  /** Optional Quick Key modal opener for quiet inline row links. */
  openQuickKey?: () => void;
  /** Optional Fetch Tab unified identity cards + inline smart-paste detector slot. */
  mountFetchIdentityAndDetect?: (
    el: HTMLElement,
    sync: {
      applyConfigState: (patch: {
        school_id?: string;
        institution_mode?: "auto" | "direct" | "webvpn";
        webvpn_base?: string;
      }) => void;
      refreshDiagnostics: (force?: boolean) => void;
    }
  ) => void;
  /** Optional Fetch Tab live 3-layer verification button mounted cleanly inside the status row. */
  mountFetchVerifyButton?: (
    actionsEl: HTMLElement,
    proofHost: HTMLElement
  ) => void;
}

/** Map legacy `activeTab` + `_selectedDetailModule` to the active v2.1.0 tab highlight. */
export function mapLegacyTabToV21Tab(
  activeTab: string,
  selectedDetailModule?: string
): V21SettingsTabId {
  if (V21_TAB_IDS.includes(activeTab)) {
    return activeTab as V21SettingsTabId;
  }
  if (activeTab === "storage") return "kernel_storage";
  if (activeTab === "appearance") return "reading_trans";
  if (activeTab === "help") return "overview";
  if (activeTab === "module-detail") {
    if (selectedDetailModule === "library") return "zotero";
    if (selectedDetailModule === "ocr" || selectedDetailModule === "memory") {
      return "ocr_embed";
    }
    return "kernel_storage";
  }
  return "overview";
}

function el<K extends keyof HTMLElementTagNameMap>(
  parent: HTMLElement,
  tag: K,
  opts?: { cls?: string; text?: string; attr?: Record<string, string> }
): HTMLElementTagNameMap[K] {
  const node = parent.ownerDocument.createElement(tag);
  if (opts?.cls) node.className = opts.cls;
  if (opts?.text !== undefined) node.textContent = opts.text;
  if (opts?.attr) {
    for (const [k, v] of Object.entries(opts.attr)) {
      node.setAttribute(k, v);
    }
  }
  parent.appendChild(node);
  return node;
}

function readStringSetting(
  settings: PaperForgeSettings,
  key: string,
  fallback = ""
): string {
  const v = (settings as Record<string, unknown>)[key];
  return typeof v === "string" ? v : fallback;
}

function writeSetting(
  settings: PaperForgeSettings,
  key: string,
  value: unknown
): void {
  (settings as Record<string, unknown>)[key] = value;
}

function setInlineStatus(
  slot: HTMLElement,
  tone: "idle" | "ok" | "warn" | "err",
  text: string,
  showIdleDot = false
): void {
  const copyCls = slot.classList.contains("is-copy-note")
    ? " is-copy-note"
    : "";
  slot.className =
    tone === "idle"
      ? `pf-set-inline-status${copyCls}`
      : `pf-set-inline-status is-${tone}${copyCls}`;
  slot.textContent = "";
  if (!text) return;
  if (tone !== "idle" || showIdleDot) {
    el(slot, "span", { cls: `pf-set-dot is-${tone}` });
  }
  el(slot, "span", { text });
}

function applyReactionToSlot(
  slot: HTMLElement,
  input: Parameters<typeof resolveUiReaction>[0],
  isZh?: boolean,
  onAction?: (actionId: string) => void
): void {
  const resolvedZh = isZh ?? getActiveLang() === "zh";
  const rx = resolveUiReaction({ ...input, hasInlineSlot: true });
  const tone =
    rx.severity === "warning"
      ? "warn"
      : rx.severity === "info"
        ? "idle"
        : "err";
  let msg = rx.inlineMessage || rx.humanMessage;
  if (resolvedZh && msg.startsWith("Failed to save API key:")) {
    msg = `保存密钥失败：${msg.slice("Failed to save API key:".length).trim()}`;
  } else if (resolvedZh && msg.startsWith("Failed to save setting:")) {
    msg = `保存配置失败：${msg.slice("Failed to save setting:".length).trim()}`;
  } else if (resolvedZh && /^Operation did not complete\.?/i.test(msg)) {
    msg = "操作未完成，请重试。";
  }
  setInlineStatus(slot, tone, msg);
  if (rx.suggestedAction) {
    const action = rx.suggestedAction;
    const translated = t(action.labelKey);
    const label =
      translated && translated !== action.labelKey ? translated : action.id;
    const actionBtn = el(slot, "button", {
      cls: "pf-set-btn is-ghost pf-set-inline-action",
      text: label,
      attr: {
        type: "button",
        "data-pf-action-id": action.id,
        "data-pf-testid": "v21-inline-suggested-action",
      },
    }) as HTMLButtonElement;
    actionBtn.addEventListener("click", () => {
      if (onAction) {
        onAction(action.id);
        return;
      }
      if (action.id === "credential.focus_input") {
        const row = slot.closest(".pf-set-row") ?? slot.parentElement;
        row?.querySelector<HTMLInputElement>("input")?.focus();
      } else if (action.id === "credential.copy_libsecret_cmd") {
        const cmd = "sudo apt install libsecret-tools";
        void navigator.clipboard?.writeText?.(cmd).catch(() => undefined);
      } else if (action.id === "config.migrate") {
        const migrateBtn = slot.ownerDocument?.querySelector<HTMLButtonElement>(
          '[data-pf-testid="config-migration-btn"]'
        );
        migrateBtn?.click();
      }
    });
  }
}

const explicitRemoteEmbedSettings = new WeakSet<object>();

// ── Client-scoped short-TTL & in-flight dedup caches (A1-2 / F-04) ──
const KERNEL_STATE_TTL_MS = 3000;
const ZOTERO_COLS_TTL_MS = 5000;
const EMBED_STATUS_TTL_MS = 3000;
const FETCH_CACHE_TTL_MS = 5000;

interface KernelStateCacheEntry {
  value: KernelStateDto | null;
  ts: number;
  inflight: Promise<KernelStateDto | null> | null;
}
interface ZoteroColsCacheEntry {
  items: V21ZoteroCollectionItem[];
  ts: number;
  inflight: Promise<V21ZoteroCollectionItem[]> | null;
}
interface EmbedStatusCacheEntry {
  nativeStatus?: Record<string, unknown> | null;
  nativeTs?: number;
  nativeInflight?: Promise<Record<string, unknown> | null> | null;
  embedStatus?: Record<string, unknown> | null;
  embedTs?: number;
  embedInflight?: Promise<Record<string, unknown> | null> | null;
}
interface FetchTabCacheEntry {
  schools?: NativeFetchSchoolDto[];
  schoolsTs?: number;
  schoolsInflight?: Promise<NativeFetchSchoolDto[] | null> | null;
  diag?: NativeFetchDiagnosticsDto | null;
  diagTs?: number;
  diagInflight?: Promise<NativeFetchDiagnosticsDto | null> | null;
}

const kernelStateCacheByClient = new WeakMap<object, KernelStateCacheEntry>();
const zoteroColsCacheByClient = new WeakMap<
  object,
  Map<string, ZoteroColsCacheEntry>
>();
const embedStatusCacheByClient = new WeakMap<object, EmbedStatusCacheEntry>();
const fetchTabCacheByClient = new WeakMap<object, FetchTabCacheEntry>();

/** Invalidate short-TTL V2.1 layout RPC caches on explicit refresh / rescan / sync. */
export function invalidateV21ClientCaches(
  cli: PaperForgeClient | null | undefined,
  scope: "all" | "kernel" | "zotero" | "embed" | "fetch" = "all"
): void {
  if (!cli || typeof cli !== "object") return;
  if (scope === "all" || scope === "kernel") {
    kernelStateCacheByClient.delete(cli);
  }
  if (scope === "all" || scope === "zotero") {
    zoteroColsCacheByClient.delete(cli);
  }
  if (scope === "all" || scope === "embed") {
    embedStatusCacheByClient.delete(cli);
  }
  if (scope === "all" || scope === "fetch") {
    const f = fetchTabCacheByClient.get(cli);
    if (f) {
      f.diagTs = 0;
      f.diagInflight = null;
      if (scope === "all") {
        f.schoolsTs = 0;
        f.schoolsInflight = null;
      }
    }
  }
}

function fetchKernelStateCached(
  cli: PaperForgeClient | null,
  force = false
): Promise<KernelStateDto | null> {
  if (!cli || typeof cli.kernelState !== "function") {
    return Promise.resolve(null);
  }
  const now = Date.now();
  let entry = kernelStateCacheByClient.get(cli);
  if (!entry) {
    entry = { value: null, ts: 0, inflight: null };
    kernelStateCacheByClient.set(cli, entry);
  }
  if (!force && entry.value && now - entry.ts < KERNEL_STATE_TTL_MS) {
    return Promise.resolve(entry.value);
  }
  if (!force && entry.inflight) {
    return entry.inflight;
  }
  const target = entry;
  const p = Promise.resolve(cli.kernelState())
    .then((next) => {
      if (next) {
        target.value = next;
        target.ts = Date.now();
      }
      return next ?? null;
    })
    .catch(() => null)
    .finally(() => {
      if (target.inflight === p) target.inflight = null;
    });
  target.inflight = p;
  return p;
}

function fetchZoteroCollectionsCached(
  cli: PaperForgeClient | null,
  dir: string | undefined,
  force = false
): Promise<V21ZoteroCollectionItem[]> {
  if (!cli || typeof cli.nativeZoteroCollections !== "function") {
    return Promise.resolve([]);
  }
  const key = (dir || "").trim();
  const now = Date.now();
  let byDir = zoteroColsCacheByClient.get(cli);
  if (!byDir) {
    byDir = new Map();
    zoteroColsCacheByClient.set(cli, byDir);
  }
  let entry = byDir.get(key);
  if (!entry) {
    entry = { items: [], ts: 0, inflight: null };
    byDir.set(key, entry);
  }
  if (!force && entry.ts > 0 && now - entry.ts < ZOTERO_COLS_TTL_MS) {
    return Promise.resolve(entry.items);
  }
  if (!force && entry.inflight) {
    return entry.inflight;
  }
  const target = entry;
  const p = Promise.resolve(cli.nativeZoteroCollections(key || undefined))
    .then((res) => {
      const mapped: V21ZoteroCollectionItem[] = Array.isArray(res?.collections)
        ? res.collections.map((c) => {
            const rec = c as {
              key?: string;
              name?: string;
              path?: string;
              parent_key?: string;
              item_count?: number;
              paper_count?: number;
              count?: number;
              top_level?: boolean;
            };
            const cnt = rec.item_count ?? rec.paper_count ?? rec.count;
            return {
              key: String(rec.key || rec.name || ""),
              name: String(rec.name || rec.path || ""),
              path: rec.path ? String(rec.path) : undefined,
              parent_key: rec.parent_key ? String(rec.parent_key) : undefined,
              item_count: typeof cnt === "number" ? cnt : undefined,
              count: typeof cnt === "number" ? cnt : undefined,
              top_level: rec.top_level,
            };
          })
        : [];
      target.items = mapped;
      target.ts = Date.now();
      return mapped;
    })
    .catch(() => [])
    .finally(() => {
      if (target.inflight === p) target.inflight = null;
    });
  target.inflight = p;
  return p;
}

function getEmbedCache(cli: PaperForgeClient): EmbedStatusCacheEntry {
  let entry = embedStatusCacheByClient.get(cli);
  if (!entry) {
    entry = {};
    embedStatusCacheByClient.set(cli, entry);
  }
  return entry;
}

function fetchNativeEmbedStatusCached(
  cli: PaperForgeClient,
  force = false
): Promise<Record<string, unknown> | null> {
  if (typeof cli.nativeEmbedStatus !== "function") return Promise.resolve(null);
  const entry = getEmbedCache(cli);
  const now = Date.now();
  if (
    !force &&
    entry.nativeStatus !== undefined &&
    entry.nativeTs &&
    now - entry.nativeTs < EMBED_STATUS_TTL_MS
  ) {
    return Promise.resolve(entry.nativeStatus);
  }
  if (!force && entry.nativeInflight) return entry.nativeInflight;
  const p = Promise.resolve(cli.nativeEmbedStatus())
    .then((res) => {
      const obj =
        res && typeof res === "object"
          ? (res as unknown as Record<string, unknown>)
          : null;
      entry.nativeStatus = obj;
      entry.nativeTs = Date.now();
      return obj;
    })
    .catch(() => null)
    .finally(() => {
      if (entry.nativeInflight === p) entry.nativeInflight = null;
    });
  entry.nativeInflight = p;
  return p;
}

function fetchEmbedStatusCached(
  cli: PaperForgeClient,
  force = false
): Promise<Record<string, unknown> | null> {
  if (typeof cli.embedStatus !== "function") return Promise.resolve(null);
  const entry = getEmbedCache(cli);
  const now = Date.now();
  if (
    !force &&
    entry.embedStatus !== undefined &&
    entry.embedTs &&
    now - entry.embedTs < EMBED_STATUS_TTL_MS
  ) {
    return Promise.resolve(entry.embedStatus);
  }
  if (!force && entry.embedInflight) return entry.embedInflight;
  const p = Promise.resolve(cli.embedStatus())
    .then((res) => {
      const obj =
        res && typeof res === "object"
          ? (res as unknown as Record<string, unknown>)
          : null;
      entry.embedStatus = obj;
      entry.embedTs = Date.now();
      return obj;
    })
    .catch(() => null)
    .finally(() => {
      if (entry.embedInflight === p) entry.embedInflight = null;
    });
  entry.embedInflight = p;
  return p;
}

function getFetchCache(cli: PaperForgeClient): FetchTabCacheEntry {
  let entry = fetchTabCacheByClient.get(cli);
  if (!entry) {
    entry = {};
    fetchTabCacheByClient.set(cli, entry);
  }
  return entry;
}

function fetchSchoolsCached(
  cli: PaperForgeClient | null,
  force = false
): Promise<NativeFetchSchoolDto[] | null> {
  if (!cli || typeof cli.nativeFetchSchools !== "function") {
    return Promise.resolve(null);
  }
  const entry = getFetchCache(cli);
  const now = Date.now();
  if (
    !force &&
    entry.schools &&
    entry.schools.length > 0 &&
    entry.schoolsTs &&
    now - entry.schoolsTs < FETCH_CACHE_TTL_MS
  ) {
    return Promise.resolve(entry.schools);
  }
  if (!force && entry.schoolsInflight) return entry.schoolsInflight;
  const p = Promise.resolve(cli.nativeFetchSchools())
    .then((r) => {
      const list = Array.isArray(r?.schools) ? r.schools : null;
      if (list && list.length > 0) {
        entry.schools = list;
        entry.schoolsTs = Date.now();
      }
      return list;
    })
    .catch(() => null)
    .finally(() => {
      if (entry.schoolsInflight === p) entry.schoolsInflight = null;
    });
  entry.schoolsInflight = p;
  return p;
}

function fetchDiagCached(
  cli: PaperForgeClient | null,
  force = false
): Promise<NativeFetchDiagnosticsDto | null> {
  if (!cli || typeof cli.nativeFetchDiagnostics !== "function") {
    return Promise.resolve(null);
  }
  const entry = getFetchCache(cli);
  const now = Date.now();
  if (
    !force &&
    entry.diag !== undefined &&
    entry.diagTs &&
    now - entry.diagTs < FETCH_CACHE_TTL_MS
  ) {
    return Promise.resolve(entry.diag);
  }
  if (!force && entry.diagInflight) return entry.diagInflight;
  const p = Promise.resolve(cli.nativeFetchDiagnostics())
    .then((d) => {
      if (d) {
        entry.diag = d;
        entry.diagTs = Date.now();
      }
      return d ?? null;
    })
    .catch(() => null)
    .finally(() => {
      if (entry.diagInflight === p) entry.diagInflight = null;
    });
  entry.diagInflight = p;
  return p;
}

async function persistConfigField(
  host: V21SettingsHost,
  key: string,
  value: string | boolean,
  statusSlot: HTMLElement,
  onRevert?: () => void,
  opts?: { emptyStatusText?: string }
): Promise<boolean> {
  const prev = (host.settings as Record<string, unknown>)[key];
  try {
    const cli = host.getClient();
    const vaultInitialized = host.isVaultInitialized?.() !== false;
    if (vaultInitialized && cli && typeof cli.configSet === "function") {
      try {
        await cli.configSet(key, value);
      } catch (cfgErr) {
        const msg = String(
          (cfgErr as { message?: unknown })?.message ?? cfgErr ?? ""
        );
        const code = String((cfgErr as { code?: unknown })?.code ?? "");
        const isUninitializedVault =
          code === "config.not_found" ||
          /paperforge\.json|config\.not_found|not initialized/i.test(
            `${code} ${msg}`
          );
        if (!isUninitializedVault) {
          throw cfgErr;
        }
      }
    }
    writeSetting(host.settings, key, value);
    await host.saveSettings();
    if (opts?.emptyStatusText && value === "") {
      setInlineStatus(statusSlot, "idle", opts.emptyStatusText);
    } else {
      setInlineStatus(statusSlot, "ok", host.isZh ? "已保存" : "Saved");
    }
    return true;
  } catch (err) {
    writeSetting(host.settings, key, prev);
    onRevert?.();
    const code = String((err as { code?: unknown })?.code ?? "");
    applyReactionToSlot(
      statusSlot,
      {
        code: code || undefined,
        stage: "save",
        hasInlineSlot: true,
        rawMessage: (err as { message?: unknown })?.message ?? err,
      },
      host.isZh
    );
    return false;
  }
}

async function safeRpcJson<T>(
  cli: PaperForgeClient | null,
  op: string,
  timeoutMs = 3000
): Promise<T | null> {
  if (!cli) return null;
  const anyCli = cli as unknown as {
    nativeTransStatus?: () => Promise<T | null>;
    nativeFetchStatus?: () => Promise<T | null>;
    _transport?: {
      rpc?: (req: Record<string, unknown>, ms?: number) => Promise<string>;
    };
  };
  if (
    op === "native.trans.status" &&
    typeof anyCli.nativeTransStatus === "function"
  ) {
    return anyCli.nativeTransStatus().catch(() => null);
  }
  if (
    op === "native.fetch.status" &&
    typeof anyCli.nativeFetchStatus === "function"
  ) {
    return anyCli.nativeFetchStatus().catch(() => null);
  }
  const rpc = anyCli._transport?.rpc;
  if (typeof rpc !== "function") return null;
  try {
    const raw = await rpc.call(anyCli._transport, { op }, timeoutMs);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || parsed.ok === false) {
      return null;
    }
    const payload =
      parsed.ok === true &&
      parsed.data &&
      typeof parsed.data === "object" &&
      !Array.isArray(parsed.data)
        ? parsed.data
        : parsed;
    return payload as T;
  } catch {
    return null;
  }
}

function createSection(
  parent: HTMLElement,
  title: string,
  testId?: string,
  meta?: string
): HTMLElement {
  const sec = el(parent, "section", {
    cls: "pf-set-section",
    attr: testId ? { "data-pf-testid": testId } : undefined,
  });
  const head = el(sec, "div", { cls: "pf-set-section-head" });
  el(head, "h3", { cls: "pf-set-section-title", text: title });
  if (meta) {
    el(head, "span", { cls: "pf-set-section-meta", text: meta });
  }
  return el(sec, "div", { cls: "pf-set-group" });
}

function createRow(
  parent: HTMLElement,
  opts: {
    label: string;
    desc?: string;
    stacked?: boolean;
    testId?: string;
    field?: string;
  }
): { row: HTMLElement; copy: HTMLElement; ctrl: HTMLElement } {
  const attr: Record<string, string> = {};
  if (opts.testId) attr["data-pf-testid"] = opts.testId;
  if (opts.field) attr["data-pf-field"] = opts.field;
  const row = el(parent, "div", {
    cls: opts.stacked ? "pf-set-row is-stacked" : "pf-set-row",
    attr: Object.keys(attr).length > 0 ? attr : undefined,
  });
  const copy = el(row, "div", { cls: "pf-set-row-copy" });
  el(copy, "div", { cls: "pf-set-row-label", text: opts.label });
  if (opts.desc) {
    el(copy, "div", { cls: "pf-set-row-desc", text: opts.desc });
  }
  const ctrl = el(row, "div", { cls: "pf-set-row-ctrl" });
  return { row, copy, ctrl };
}

function createSegmentedControl<T extends string>(
  parent: HTMLElement,
  options: readonly { value: T; label: string; testId?: string }[],
  activeValue: T,
  onSelect: (next: T) => void,
  ariaLabel: string,
  groupTestId?: string
): {
  root: HTMLElement;
  setActive: (v: T) => void;
  prependOption: (
    opt: { value: T; label: string; testId?: string },
    activate?: boolean
  ) => HTMLButtonElement;
} {
  const root = el(parent, "div", {
    cls: "pf-set-seg",
    attr: {
      role: "group",
      "aria-label": ariaLabel,
      ...(groupTestId ? { "data-pf-testid": groupTestId } : {}),
    },
  });
  const btns = new Map<T, HTMLButtonElement>();
  const setActive = (v: T) => {
    for (const [val, btn] of btns) {
      const on = val === v;
      btn.classList.toggle("is-active", on);
      btn.setAttribute("aria-pressed", String(on));
    }
  };
  const makeBtn = (
    opt: { value: T; label: string; testId?: string },
    isOn: boolean
  ): HTMLButtonElement => {
    const btn = root.ownerDocument.createElement("button");
    btn.type = "button";
    btn.className = `pf-set-seg-btn${isOn ? " is-active" : ""}`;
    btn.textContent = opt.label;
    btn.setAttribute("aria-pressed", String(isOn));
    if (opt.testId) btn.setAttribute("data-pf-testid", opt.testId);
    btn.addEventListener("click", () => {
      if (btn.disabled) return;
      onSelect(opt.value);
    });
    btns.set(opt.value, btn);
    return btn;
  };
  for (const opt of options) {
    root.appendChild(makeBtn(opt, opt.value === activeValue));
  }
  const prependOption = (
    opt: { value: T; label: string; testId?: string },
    activate = false
  ): HTMLButtonElement => {
    const existing = btns.get(opt.value);
    if (existing) {
      if (activate) setActive(opt.value);
      return existing;
    }
    const btn = makeBtn(opt, false);
    root.insertBefore(btn, root.firstChild);
    if (activate) setActive(opt.value);
    return btn;
  };
  return { root, setActive, prependOption };
}

function appendKeyLink(
  parent: HTMLElement,
  url: string,
  isZh: boolean,
  testId?: string,
  tooltip?: string
): void {
  if (!url) return;
  el(parent, "a", {
    cls: "pf-set-key-link",
    text: isZh ? "获取密钥 ↗" : "Get key ↗",
    attr: {
      href: url,
      target: "_blank",
      rel: "noopener noreferrer",
      ...(testId ? { "data-pf-testid": testId } : {}),
      ...(tooltip ? { title: tooltip } : {}),
    },
  });
}

async function runProviderProbe(
  host: V21SettingsHost,
  slot: HTMLElement,
  opts: {
    service: "trans" | "embed" | "ocr" | "easyscholar";
    provider?: string;
    baseUrl?: string;
    model?: string;
    apiKey?: string;
    modelStatusSlot?: HTMLElement | null;
    fallback?: () => Promise<boolean>;
  }
): Promise<void> {
  const cli = host.getClient();
  if (cli && typeof cli.nativeProviderTest === "function") {
    const res = await cli.nativeProviderTest(opts);
    if (res) {
      if (res.reachable) {
        const extra = res.model_count ? ` · ${res.model_count} models` : "";
        setInlineStatus(slot, "ok", `${res.latency_ms} ms${extra}`);
        if (opts.modelStatusSlot?.classList.contains("is-err")) {
          setInlineStatus(opts.modelStatusSlot, "idle", "");
        }
      } else {
        const rawMsg =
          res.message || (host.isZh ? "连接未通过" : "Test failed");
        const isModelErr =
          /\b404\b|model_not_found|model\b.*(?:not\s+found|does\s+not\s+exist)/i.test(
            rawMsg
          );
        if (isModelErr && opts.modelStatusSlot) {
          setInlineStatus(
            slot,
            "ok",
            host.isZh ? "接口可达 · 请检查模型" : "Endpoint OK · check model"
          );
          applyReactionToSlot(
            opts.modelStatusSlot,
            {
              stage: "test",
              hasInlineSlot: true,
              rawMessage: rawMsg,
            },
            host.isZh
          );
        } else {
          applyReactionToSlot(
            slot,
            {
              stage: "test",
              hasInlineSlot: true,
              rawMessage: rawMsg,
            },
            host.isZh
          );
        }
      }
      return;
    }
  }
  if (opts.fallback && (await opts.fallback())) return;
  setInlineStatus(slot, "warn", host.isZh ? "引擎暂不可用" : "Unavailable");
}

/** Shared OS keyring credential row (never writes plaintext to data.json or argv). */
function renderKeyringSecretRow(
  parent: HTMLElement,
  host: V21SettingsHost,
  opts: {
    kind: "ocr" | "embedding" | "easyscholar" | "trans";
    label: string;
    desc?: string;
    configuredFlag: string;
    providerId?: string;
    providerMetaKey?: string;
    placeholderUnset: string;
    testIdPrefix: string;
    keyUrl?: string;
    keyOptional?: boolean;
    hasBaseUrl?: boolean;
    onInputMounted?: (getValue: () => string) => void;
    onTest?: (statusSlot: HTMLElement, inputVal: string) => Promise<void>;
    onSaved?: () => void;
  }
): HTMLElement {
  const { row, copy, ctrl } = createRow(parent, {
    label: opts.label,
    desc: opts.desc,
    stacked: true,
    testId: `${opts.testIdPrefix}-row`,
  });
  row.classList.add("is-key-row");
  const headLine = copy.ownerDocument.createElement("div");
  headLine.className = "pf-set-key-head";
  copy.insertBefore(headLine, copy.firstChild);
  const labelWrap = el(headLine, "span", { cls: "pf-set-key-label-wrap" });
  const labelNode = copy.querySelector(".pf-set-row-label");
  if (labelNode) labelWrap.appendChild(labelNode);
  if (opts.keyUrl) {
    appendKeyLink(
      labelWrap,
      opts.keyUrl,
      host.isZh,
      `${opts.testIdPrefix}-link`
    );
  }
  const settingsRec = host.settings as Record<string, unknown>;
  const configured = Boolean(settingsRec[opts.configuredFlag]);
  const savedProvider =
    opts.providerMetaKey &&
    typeof settingsRec[opts.providerMetaKey] === "string"
      ? String(settingsRec[opts.providerMetaKey]).trim()
      : "";
  const providerMismatch =
    configured &&
    Boolean(opts.providerId) &&
    savedProvider.length > 0 &&
    savedProvider !== opts.providerId;

  const secretWrap = el(ctrl, "div", { cls: "pf-secret-field" });
  const input = el(secretWrap, "input", {
    cls: "pf-set-input is-key pf-secret-value",
    attr: {
      type: "password",
      autocomplete: "off",
      placeholder:
        configured && !providerMismatch
          ? host.isZh
            ? "••••••••（已存入密钥链）"
            : "•••••••• (in keyring)"
          : opts.placeholderUnset,
      "data-pf-testid": `${opts.testIdPrefix}-input`,
    },
  }) as HTMLInputElement;
  opts.onInputMounted?.(() => input.value);

  const secretActions = el(secretWrap, "div", { cls: "pf-secret-actions" });
  const eyeBtn = el(secretActions, "button", {
    cls: "pf-set-btn is-ghost",
    text: host.isZh ? "显示" : "Show",
    attr: {
      type: "button",
      "aria-pressed": "false",
      "data-pf-testid": `${opts.testIdPrefix}-toggle`,
    },
  }) as HTMLButtonElement;
  eyeBtn.addEventListener("click", () => {
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    eyeBtn.textContent = show
      ? host.isZh
        ? "隐藏"
        : "Hide"
      : host.isZh
        ? "显示"
        : "Show";
    eyeBtn.setAttribute("aria-pressed", String(show));
  });

  const saveBtn = el(secretActions, "button", {
    cls: "pf-set-btn",
    text:
      configured && !providerMismatch
        ? host.isZh
          ? "更换"
          : "Replace"
        : host.isZh
          ? "保存"
          : "Save",
    attr: {
      type: "button",
      "data-pf-testid": `${opts.testIdPrefix}-save`,
    },
  }) as HTMLButtonElement;

  let testBtn: HTMLButtonElement | null = null;
  if (opts.onTest) {
    testBtn = el(secretActions, "button", {
      cls: "pf-set-btn pf-loading-btn",
      attr: {
        type: "button",
        "data-pf-testid": `${opts.testIdPrefix}-test`,
      },
    }) as HTMLButtonElement;
    el(testBtn, "span", {
      cls: "pf-btn-label",
      text: host.isZh ? "测试" : "Test",
    });
  }

  let clearConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  let clearConfirming = false;
  const clearBtn = el(secretActions, "button", {
    cls: `pf-set-btn is-ghost pf-v21-key-clear-btn${configured ? "" : " pf-is-hidden"}`,
    text: host.isZh ? "清除" : "Clear",
    attr: {
      type: "button",
      "data-pf-testid": `${opts.testIdPrefix}-clear`,
    },
  }) as HTMLButtonElement;
  clearBtn.hidden = !configured;
  const resetClearConfirm = () => {
    clearConfirming = false;
    if (clearConfirmTimer) {
      clearTimeout(clearConfirmTimer);
      clearConfirmTimer = null;
    }
    clearBtn.textContent = host.isZh ? "清除" : "Clear";
    clearBtn.removeAttribute("data-pf-confirming");
  };
  const setClearVisible = (show: boolean) => {
    clearBtn.classList.toggle("pf-is-hidden", !show);
    clearBtn.hidden = !show;
    if (!show) resetClearConfirm();
  };
  host.registerCleanup?.(resetClearConfirm);

  const statusSlot = el(headLine, "span", {
    cls: "pf-set-inline-status",
    attr: {
      role: "status",
      "aria-live": "polite",
      "data-pf-testid": `${opts.testIdPrefix}-status`,
    },
  });
  if (providerMismatch) {
    setInlineStatus(
      statusSlot,
      "warn",
      host.isZh
        ? `当前密钥属于 ${savedProvider}，请为新服务商保存密钥`
        : `Saved key is for ${savedProvider} — save a key for this provider`
    );
  } else if (configured) {
    setInlineStatus(statusSlot, "ok", host.isZh ? "已存 · 密钥链" : "Keyring");
  } else if (opts.keyOptional) {
    const hasBase = opts.hasBaseUrl !== false;
    setInlineStatus(
      statusSlot,
      "idle",
      hasBase
        ? host.isZh
          ? "免密钥可直接测试或使用"
          : "No key needed · untested"
        : host.isZh
          ? "免密钥 · 请填写接口地址后测试"
          : "No key needed · enter Endpoint URL",
      true
    );
  }

  clearBtn.addEventListener("click", () => {
    if (!clearConfirming) {
      clearConfirming = true;
      clearBtn.textContent = host.isZh ? "确认清除" : "Confirm clear";
      clearBtn.setAttribute("data-pf-confirming", "1");
      setInlineStatus(
        statusSlot,
        "warn",
        host.isZh ? "再次点击以清除已存密钥" : "Click again to clear saved key"
      );
      if (clearConfirmTimer) clearTimeout(clearConfirmTimer);
      clearConfirmTimer = setTimeout(() => {
        if (!clearBtn.isConnected) return;
        resetClearConfirm();
        setInlineStatus(
          statusSlot,
          "ok",
          host.isZh ? "已存 · 密钥链" : "Keyring"
        );
      }, 4500);
      return;
    }
    resetClearConfirm();
    clearBtn.disabled = saveBtn.disabled = input.disabled = true;
    if (testBtn) testBtn.disabled = true;
    setInlineStatus(statusSlot, "idle", host.isZh ? "清除中…" : "Clearing…");
    void (async () => {
      try {
        if (typeof host.authDeleteSecret === "function") {
          const res = await host.authDeleteSecret(opts.kind);
          if (!res.ok) {
            applyReactionToSlot(
              statusSlot,
              {
                code: res.code,
                stage: "save",
                hasInlineSlot: true,
                rawMessage:
                  res.error ||
                  (host.isZh ? "清除密钥失败" : "Failed to clear key"),
              },
              host.isZh
            );
            return;
          }
        }
        input.value = "";
        writeSetting(host.settings, opts.configuredFlag, false);
        if (opts.providerMetaKey) {
          writeSetting(host.settings, opts.providerMetaKey, "");
        }
        await host.saveSettings();
        input.placeholder = opts.placeholderUnset;
        saveBtn.textContent = host.isZh ? "保存" : "Save";
        setClearVisible(false);
        setInlineStatus(
          statusSlot,
          "idle",
          host.isZh ? "已清除密钥" : "Key cleared",
          true
        );
        opts.onSaved?.();
      } catch (err) {
        applyReactionToSlot(
          statusSlot,
          {
            code: String((err as { code?: unknown })?.code ?? "") || undefined,
            stage: "save",
            hasInlineSlot: true,
            rawMessage: (err as { message?: unknown })?.message ?? err,
          },
          host.isZh
        );
      } finally {
        clearBtn.disabled = saveBtn.disabled = input.disabled = false;
        if (testBtn) testBtn.disabled = false;
      }
    })();
  });

  saveBtn.addEventListener("click", () => {
    resetClearConfirm();
    const val = input.value.trim();
    if (!val) {
      if (opts.keyOptional) {
        saveBtn.disabled = input.disabled = true;
        if (testBtn) testBtn.disabled = true;
        setInlineStatus(statusSlot, "idle", host.isZh ? "保存中…" : "Saving…");
        void (async () => {
          try {
            const cli = host.getClient();
            if (typeof cli?.authDeleteSecret === "function") {
              await cli.authDeleteSecret(opts.kind).catch(() => false);
            } else if (typeof host.authDeleteSecret === "function") {
              await host
                .authDeleteSecret(opts.kind)
                .catch(() => ({ ok: false }));
            }
            writeSetting(host.settings, opts.configuredFlag, false);
            if (opts.providerMetaKey) {
              writeSetting(host.settings, opts.providerMetaKey, "");
            }
            await host.saveSettings();
            input.placeholder = opts.placeholderUnset;
            saveBtn.textContent = host.isZh ? "保存" : "Save";
            setClearVisible(false);
            setInlineStatus(
              statusSlot,
              "ok",
              host.isZh ? "免密钥模式 · 已保存" : "Keyless mode · Saved"
            );
            opts.onSaved?.();
          } catch (err) {
            applyReactionToSlot(
              statusSlot,
              {
                code:
                  String((err as { code?: unknown })?.code ?? "") || undefined,
                stage: "save",
                hasInlineSlot: true,
                rawMessage: (err as { message?: unknown })?.message ?? err,
              },
              host.isZh
            );
          } finally {
            saveBtn.disabled = input.disabled = false;
            if (testBtn) testBtn.disabled = false;
          }
        })();
        return;
      }
      setInlineStatus(
        statusSlot,
        "err",
        host.isZh ? "请输入 API Key" : "Enter an API key first"
      );
      return;
    }
    saveBtn.disabled = input.disabled = true;
    if (testBtn) testBtn.disabled = true;
    setInlineStatus(statusSlot, "idle", host.isZh ? "保存中…" : "Saving…");
    void (async () => {
      try {
        const res = await host.authSetSecret(opts.kind, val);
        if (!res.ok) {
          applyReactionToSlot(
            statusSlot,
            {
              code: res.code,
              stage: "save",
              hasInlineSlot: true,
              rawMessage: res.error || (host.isZh ? "保存失败" : "Save failed"),
            },
            host.isZh
          );
          return;
        }
        input.value = "";
        writeSetting(host.settings, opts.configuredFlag, true);
        if (opts.providerMetaKey && opts.providerId) {
          writeSetting(host.settings, opts.providerMetaKey, opts.providerId);
        }
        await host.saveSettings();
        input.placeholder = host.isZh
          ? "••••••••（已存入密钥链）"
          : "•••••••• (in keyring)";
        saveBtn.textContent = host.isZh ? "更换" : "Replace";
        setClearVisible(true);
        setInlineStatus(
          statusSlot,
          "ok",
          host.isZh ? "已存 · 密钥链" : "Keyring"
        );
        opts.onSaved?.();
      } catch (err) {
        applyReactionToSlot(
          statusSlot,
          {
            code: String((err as { code?: unknown })?.code ?? "") || undefined,
            stage: "save",
            hasInlineSlot: true,
            rawMessage: (err as { message?: unknown })?.message ?? err,
          },
          host.isZh
        );
      } finally {
        saveBtn.disabled = input.disabled = false;
        if (testBtn) testBtn.disabled = false;
      }
    })();
  });

  if (testBtn && opts.onTest) {
    const runTest = opts.onTest;
    testBtn.addEventListener("click", () => {
      resetClearConfirm();
      testBtn!.disabled = true;
      testBtn!.classList.add("is-loading");
      setInlineStatus(statusSlot, "idle", host.isZh ? "测试中…" : "Testing…");
      void runTest(statusSlot, input.value.trim()).finally(() => {
        testBtn!.classList.remove("is-loading");
        testBtn!.disabled = false;
      });
    });
  }

  return row;
}

/** Global Unified API Provider Card (key + Get Key link + Test + Model + Fetch Models + Base URL). */
export function renderUnifiedProviderCard(
  parent: HTMLElement,
  host: V21SettingsHost,
  opts: {
    service: "trans" | "embed";
    kind: "trans" | "embedding";
    preset: ProviderPreset;
    baseField: string;
    modelField: string;
    configuredFlag: string;
    testIdPrefix: string;
    baseTestId?: string;
    modelTestId?: string;
    baseRowTestId?: string;
    modelRowTestId?: string;
    keyLabel: string;
    modelLabel: string;
    onFallbackTest?: (slot: HTMLElement) => Promise<boolean>;
  }
): void {
  const isZh = host.isZh;
  const s = host.settings;
  const isCustom = opts.preset.id === "custom";
  const curBase = () =>
    readStringSetting(s, opts.baseField, opts.preset.baseUrl);
  const curModel = () =>
    readStringSetting(s, opts.modelField, opts.preset.model);
  let mStatusRef: HTMLElement | null = null;

  let getKeyInputVal: () => string = () => "";
  renderKeyringSecretRow(parent, host, {
    kind: opts.kind,
    label: opts.keyLabel,
    configuredFlag: opts.configuredFlag,
    providerId: opts.preset.id,
    providerMetaKey:
      opts.service === "embed"
        ? "_embed_configured_provider"
        : "_trans_configured_provider",
    placeholderUnset: isCustom
      ? isZh
        ? "免密钥可留空"
        : "Optional for local Ollama"
      : "sk-...",
    testIdPrefix: `${opts.testIdPrefix}-key`,
    keyUrl: opts.preset.keyUrl || undefined,
    keyOptional: opts.preset.keyOptional,
    hasBaseUrl: Boolean(curBase().trim()),
    onInputMounted: (getter) => {
      getKeyInputVal = getter;
    },
    onTest: (slot, inputVal) =>
      runProviderProbe(host, slot, {
        service: opts.service,
        provider: opts.preset.id,
        baseUrl:
          curBase() || opts.preset.baseUrl || "http://127.0.0.1:11434/v1",
        model: curModel(),
        apiKey: inputVal || undefined,
        modelStatusSlot: mStatusRef,
        fallback: opts.onFallbackTest
          ? () => opts.onFallbackTest!(slot)
          : undefined,
      }),
  });

  // Model row with combo input + live [↻ 拉取模型] + dropdown
  const mRow = createRow(parent, {
    label: opts.modelLabel,
    stacked: true,
    field: opts.modelField,
    testId: opts.modelRowTestId ?? `${opts.testIdPrefix}-model-row`,
  });
  mRow.row.classList.add("is-wide-input-row");
  const mWrap = el(mRow.ctrl, "div", { cls: "pf-set-input-wrap" });
  const mInput = el(mWrap, "input", {
    cls: "pf-set-input is-mono",
    attr: {
      type: "text",
      placeholder:
        opts.preset.model ||
        (opts.service === "embed"
          ? isZh
            ? "如 nomic-embed-text / bge-m3"
            : "e.g. nomic-embed-text / bge-m3"
          : isZh
            ? "如 llama3.2 / qwen2.5"
            : "e.g. llama3.2"),
      "data-pf-testid": opts.modelTestId ?? `${opts.testIdPrefix}-model-input`,
    },
  }) as HTMLInputElement;
  const rawModelVal = curModel();
  const isUnconfiguredCustomEmbed =
    opts.service === "embed" &&
    isCustom &&
    !curBase().trim() &&
    !(s as Record<string, unknown>)[opts.configuredFlag] &&
    rawModelVal === "text-embedding-3-small";
  mInput.value = isUnconfiguredCustomEmbed ? "" : rawModelVal;
  const mSelect = el(mWrap, "select", {
    cls: "pf-set-select pf-set-model-select pf-is-hidden",
    attr: {
      "aria-label": isZh ? "选择模型" : "Pick model",
      "data-pf-testid": `${opts.testIdPrefix}-model-select`,
    },
  }) as HTMLSelectElement;
  mSelect.hidden = true;
  const fetchBtn = el(mWrap, "button", {
    cls: "pf-set-btn is-ghost",
    text: isZh ? "↻ 拉取模型" : "↻ Fetch",
    attr: {
      type: "button",
      "data-pf-testid": `${opts.testIdPrefix}-fetch-models`,
    },
  }) as HTMLButtonElement;
  const mStatus = el(mRow.ctrl, "span", {
    cls: "pf-set-inline-status",
    attr: { "data-pf-testid": `${opts.testIdPrefix}-models-status` },
  });
  mStatusRef = mStatus;
  const showModelSelect = () => {
    mInput.classList.add("pf-is-hidden");
    mInput.hidden = true;
    mSelect.classList.remove("pf-is-hidden");
    mSelect.hidden = false;
  };
  const showModelInput = (focus = false) => {
    mSelect.classList.add("pf-is-hidden");
    mSelect.hidden = true;
    mInput.classList.remove("pf-is-hidden");
    mInput.hidden = false;
    if (focus) mInput.focus();
  };
  const saveModel = (val: string) => {
    const prev = curModel();
    const next = val.trim() || opts.preset.model;
    mInput.value = next;
    void persistConfigField(host, opts.modelField, next, mStatus, () => {
      mInput.value = prev;
    });
  };
  mInput.addEventListener("change", () => saveModel(mInput.value));
  mSelect.addEventListener("change", () => {
    if (mSelect.value === CUSTOM_MODEL_OPTION_VALUE) {
      showModelInput(true);
      return;
    }
    if (mSelect.value) saveModel(mSelect.value);
  });
  fetchBtn.addEventListener("click", () => {
    const cli = host.getClient();
    const baseUrl = (
      curBase() ||
      opts.preset.baseUrl ||
      "http://127.0.0.1:11434/v1"
    ).trim();
    if (!cli || typeof cli.nativeProviderModels !== "function") {
      setInlineStatus(mStatus, "warn", isZh ? "接口暂不可用" : "Unavailable");
      return;
    }
    const unsavedApiKey = getKeyInputVal().trim();
    fetchBtn.disabled = true;
    setInlineStatus(mStatus, "idle", isZh ? "拉取中…" : "Loading…");
    void cli
      .nativeProviderModels({
        baseUrl,
        service: opts.service,
        ...(unsavedApiKey ? { apiKey: unsavedApiKey } : {}),
      })
      .then((res) => {
        const resAny = res as
          | (NonNullable<typeof res> & {
              ok?: boolean;
              error_code?: string;
              error?: string;
            })
          | null;
        if (resAny && resAny.ok === false) {
          applyReactionToSlot(
            mStatus,
            {
              code: resAny.error_code,
              stage: "test",
              hasInlineSlot: true,
              rawMessage: resAny.error || (isZh ? "拉取失败" : "Failed"),
            },
            isZh
          );
          return;
        }
        if (!res || !res.models.length) {
          setInlineStatus(mStatus, "warn", isZh ? "未返回模型" : "No models");
          return;
        }
        mSelect.textContent = "";
        const currentVal = mInput.value.trim();
        let matched = false;
        for (const modelId of res.models) {
          const opt = el(mSelect, "option", { text: modelId });
          opt.value = modelId;
          if (modelId === currentVal) {
            opt.selected = true;
            matched = true;
          }
        }
        const customOpt = el(mSelect, "option", {
          text: isZh ? "自定义输入…" : "Custom model…",
        });
        customOpt.value = CUSTOM_MODEL_OPTION_VALUE;
        if (!matched) {
          mSelect.value = res.models[0];
          saveModel(res.models[0]);
        }
        showModelSelect();
        setInlineStatus(
          mStatus,
          "ok",
          isZh
            ? `${res.models.length} 个 · ${res.elapsed_ms} ms`
            : `${res.models.length} · ${res.elapsed_ms} ms`
        );
      })
      .catch((err) =>
        applyReactionToSlot(
          mStatus,
          {
            code: String((err as { code?: unknown })?.code ?? "") || undefined,
            stage: "test",
            hasInlineSlot: true,
            rawMessage: (err as { message?: unknown })?.message ?? err,
          },
          isZh
        )
      )
      .finally(() => {
        fetchBtn.disabled = false;
      });
  });

  // Endpoint URL row (always visible for Custom / Ollama; compact disclosure otherwise)
  const mountBase = (target: HTMLElement) => {
    const bRow = createRow(target, {
      label: isZh ? "接口地址" : "Endpoint URL",
      stacked: true,
      field: opts.baseField,
      testId: opts.baseRowTestId ?? `${opts.testIdPrefix}-base-row`,
    });
    bRow.row.classList.add("is-wide-input-row");
    const bWrap = el(bRow.ctrl, "div", { cls: "pf-set-input-wrap" });
    const bInput = el(bWrap, "input", {
      cls: "pf-set-input is-mono",
      attr: {
        type: "text",
        placeholder: isZh
          ? CUSTOM_OLLAMA_PLACEHOLDER_ZH
          : CUSTOM_OLLAMA_PLACEHOLDER_EN,
        "data-pf-testid": opts.baseTestId ?? `${opts.testIdPrefix}-base-input`,
      },
    }) as HTMLInputElement;
    bInput.value = curBase();
    const bStatus = el(bWrap, "span", { cls: "pf-set-inline-status" });
    bInput.addEventListener("change", () => {
      const cleaned = bInput.value
        .trim()
        .replace(/\/+$/, "")
        .replace(/\/embeddings$/i, "");
      bInput.value = cleaned;
      const prev = curBase();
      void persistConfigField(
        host,
        opts.baseField,
        cleaned,
        bStatus,
        () => {
          bInput.value = prev;
        },
        { emptyStatusText: isZh ? "未配置" : "Not set" }
      );
    });
  };
  if (isCustom) {
    mountBase(parent);
  } else {
    const disc = el(parent, "details", {
      cls: "pf-set-disclosure",
      attr: { "data-pf-testid": `${opts.testIdPrefix}-base-disclosure` },
    });
    el(disc, "summary", {
      text: isZh ? "高级：接口地址" : "Advanced: Endpoint URL",
    });
    mountBase(el(disc, "div", { cls: "pf-set-disclosure-body" }));
  }
}

/** Render the 2-row top navigation bar: Row 1 = brand + persistent filter slot, Row 2 = 6 full-width tabs. */
export function renderV21TopBar(
  containerEl: HTMLElement,
  host: V21SettingsHost,
  activeV21Tab: V21SettingsTabId
): HTMLElement {
  const topbar = el(containerEl, "div", {
    cls: "pf-set-topbar pf-cc-topbar",
    attr: { "data-pf-testid": "v21-settings-topbar" },
  });

  const row1 = el(topbar, "div", { cls: "pf-set-topbar-row1" });
  const brand = el(row1, "div", { cls: "pf-set-brand pf-cc-topbar-left" });
  el(brand, "span", { cls: "pf-set-brand-name", text: "PaperForge" });
  el(brand, "span", { cls: "pf-set-brand-ver", text: `v${host.version}` });

  const tablist = el(topbar, "div", {
    cls: "pf-set-tabs pf-cc-topbar-center",
    attr: {
      role: "tablist",
      "aria-label": host.isZh ? "设置标签页" : "Settings tabs",
    },
  });

  const tabButtons: HTMLButtonElement[] = [];
  for (const tab of V21_SETTINGS_TABS) {
    const selected = tab.id === activeV21Tab;
    const btn = el(tablist, "button", {
      cls: `pf-set-tab pf-cc-topbar-tab${selected ? " pf-cc-topbar-tab--active" : ""}`,
      text: host.isZh ? tab.labelZh : tab.labelEn,
      attr: {
        type: "button",
        role: "tab",
        id: `pf-v21-tab-${tab.id}`,
        "aria-controls": `pf-v21-panel-${tab.id}`,
        "aria-selected": String(selected),
        tabindex: selected ? "0" : "-1",
        "data-pf-tab": tab.id,
        "data-pf-v21-tab": tab.id,
      },
    }) as HTMLButtonElement;
    btn.addEventListener("click", () => {
      host.setActiveTab(tab.id);
    });
    tabButtons.push(btn);
  }

  tablist.addEventListener("keydown", (ev: KeyboardEvent) => {
    if (ev.isComposing || ev.keyCode === 229) return;
    const doc = tablist.ownerDocument;
    const focusedIdx = tabButtons.findIndex((b) => b === doc.activeElement);
    const baseIdx =
      focusedIdx >= 0
        ? focusedIdx
        : Math.max(
            0,
            V21_SETTINGS_TABS.findIndex((t) => t.id === activeV21Tab)
          );
    let nextIdx = -1;
    if (ev.key === "ArrowRight") {
      nextIdx = (baseIdx + 1) % V21_SETTINGS_TABS.length;
    } else if (ev.key === "ArrowLeft") {
      nextIdx =
        (baseIdx - 1 + V21_SETTINGS_TABS.length) % V21_SETTINGS_TABS.length;
    } else if (ev.key === "Home") {
      nextIdx = 0;
    } else if (ev.key === "End") {
      nextIdx = V21_SETTINGS_TABS.length - 1;
    }
    if (nextIdx >= 0) {
      ev.preventDefault();
      const targetTab = V21_SETTINGS_TABS[nextIdx];
      tabButtons.forEach((b, i) => {
        const on = i === nextIdx;
        b.setAttribute("tabindex", on ? "0" : "-1");
        b.setAttribute("aria-selected", String(on));
        b.classList.toggle("pf-cc-topbar-tab--active", on);
      });
      tabButtons[nextIdx]?.focus();
      host.setActiveTab(targetTab.id);
      // Restore focus onto newly rendered active tab if setActiveTab synchronously re-rendered
      const refreshed = containerEl.querySelector<HTMLButtonElement>(
        `[data-pf-v21-tab="${targetTab.id}"]`
      );
      if (refreshed && doc.activeElement !== refreshed) {
        refreshed.focus();
      }
    }
  });

  return topbar;
}

/**
 * Calm global alert banner shown at the top of Settings ONLY when the Rust
 * kernel is actually degraded (offline or requiring legacy Python fallback).
 * Healthy telemetry lives inside Tab 6's collapsed diagnostics disclosure.
 */
export function renderKernelDegradedBanner(
  containerEl: HTMLElement,
  host: V21SettingsHost
): HTMLElement {
  const banner = el(containerEl, "div", {
    cls: "pf-set-kernel-alert pf-is-hidden",
    attr: {
      role: "alert",
      "data-pf-testid": "v21-kernel-degraded-banner",
    },
  });
  banner.hidden = true;

  let probed = host.getKernelState() !== null;
  const paint = (state: KernelStateDto | null) => {
    const caps = state?.engine_capabilities;
    if (!caps) {
      if (!probed) {
        banner.classList.add("pf-is-hidden");
        banner.hidden = true;
        banner.textContent = "";
        return;
      }
      // Probe finished without capabilities — show honest offline alert.
    }
    const daemonOk = Boolean(caps && caps.daemon?.available !== false);
    const pyReq = caps?.python_optional?.required === true;
    if (daemonOk && !pyReq) {
      banner.classList.add("pf-is-hidden");
      banner.hidden = true;
      banner.textContent = "";
      return;
    }
    banner.textContent = "";
    banner.classList.remove("pf-is-hidden");
    banner.hidden = false;
    el(banner, "span", { cls: "pf-set-dot is-warn" });
    el(banner, "span", {
      text: !daemonOk
        ? host.isZh
          ? "本地引擎暂未连接，请重新检测或前往「存储与维护」查看诊断。"
          : "Local PaperForge engine is offline. Retry detection or open Storage & Maintenance."
        : host.isZh
          ? "当前配置需要补充本地扩展组件，可前往「存储与维护」查看详情。"
          : "Current setup requires an optional local component. See Storage & Maintenance for details.",
    });
    const actions = el(banner, "span", { cls: "pf-set-kernel-alert-actions" });
    const retryBtn = el(actions, "button", {
      cls: "pf-set-btn is-ghost",
      text: host.isZh ? "重新检测" : "Retry",
      attr: {
        type: "button",
        "data-pf-testid": "v21-kernel-banner-retry",
      },
    }) as HTMLButtonElement;
    retryBtn.addEventListener("click", () => {
      const cli = host.getClient();
      if (!cli || typeof cli.kernelState !== "function") return;
      retryBtn.disabled = true;
      invalidateV21ClientCaches(cli, "kernel");
      void fetchKernelStateCached(cli, true)
        .then((next) => {
          if (!banner.isConnected) return;
          probed = true;
          if (next) host.setKernelState?.(next);
          paint(next ?? null);
        })
        .finally(() => {
          retryBtn.disabled = false;
        });
    });
    const openMaintBtn = el(actions, "button", {
      cls: "pf-set-btn",
      text: host.isZh ? "前往维护" : "Open Maintenance",
      attr: {
        type: "button",
        "data-pf-testid": "v21-kernel-banner-open-maint",
      },
    }) as HTMLButtonElement;
    openMaintBtn.addEventListener("click", () => {
      host.setActiveTab("kernel_storage");
    });
  };

  paint(host.getKernelState());
  const cli = host.getClient();
  if (cli && typeof cli.kernelState === "function") {
    void fetchKernelStateCached(cli).then((next) => {
      if (!banner.isConnected) return;
      probed = true;
      if (next) host.setKernelState?.(next);
      paint(next ?? null);
    });
  }
  return banner;
}

/** Render the 1-line `kernel.state` health strip (mounted inside Tab 6 diagnostics). */
export function renderKernelStateStrip(
  containerEl: HTMLElement,
  host: V21SettingsHost
): HTMLElement {
  const strip = el(containerEl, "div", {
    cls: "pf-set-kernel-strip",
    attr: {
      role: "status",
      "aria-live": "polite",
      "data-pf-testid": "v21-kernel-state-strip",
    },
  });

  const paint = (state: KernelStateDto | null) => {
    strip.textContent = "";
    const caps = state?.engine_capabilities;
    const addItem = (
      tone: "ok" | "warn" | "idle",
      text: string,
      strong = false
    ) => {
      const item = el(strip, "span", {
        cls: strong
          ? "pf-set-kernel-item pf-set-kernel-pill"
          : "pf-set-kernel-item",
      });
      el(item, "span", { cls: `pf-set-dot is-${tone}` });
      el(item, "span", { text });
    };
    const sep = () =>
      el(strip, "span", { cls: "pf-set-kernel-sep", text: "·" });

    if (!state || !caps) {
      addItem(
        "idle",
        host.isZh ? "本地引擎 · 检测中…" : "Local engine · Checking…",
        true
      );
      return;
    }

    const daemonOk = caps.daemon?.available === true;
    const daemonVer = caps.daemon?.version || host.version || "1.0.0";
    const pyReq = caps.python_optional?.required === true;
    const ocrOk = caps.ocr_rs?.available ?? false;
    const embedOk = caps.embed?.available ?? false;
    const transCap = (
      caps as Record<string, { available?: boolean }> | undefined
    )?.trans;
    const fetchCap = (
      caps as Record<string, { available?: boolean }> | undefined
    )?.fetch;
    const transOk = transCap?.available ?? false;
    const fetchOk = fetchCap?.available ?? false;

    addItem(
      daemonOk ? "ok" : "warn",
      host.isZh
        ? `本地引擎 ${daemonVer} ${daemonOk ? "已就绪" : "未连接"}`
        : `Local engine ${daemonVer} ${daemonOk ? "ready" : "offline"}`,
      true
    );
    sep();
    addItem(
      pyReq ? "warn" : "ok",
      host.isZh
        ? pyReq
          ? "需扩展组件"
          : "原生模式"
        : pyReq
          ? "Ext. req."
          : "Native mode"
    );
    sep();
    addItem(ocrOk ? "ok" : "idle", "OCR");
    sep();
    addItem(embedOk ? "ok" : "idle", "Embed");
    sep();
    addItem(transOk ? "ok" : "idle", "Trans");
    sep();
    addItem(fetchOk ? "ok" : "idle", "Fetch");
  };

  paint(host.getKernelState());

  const cli = host.getClient();
  if (cli && typeof cli.kernelState === "function") {
    void fetchKernelStateCached(cli).then((next) => {
      if (!next || !strip.isConnected) return;
      host.setKernelState?.(next);
      paint(next);
    });
  }

  return strip;
}

/** Tab 1: 概览 (`overview`) — Decision tree + engine summary rows + collapsible help. */
export function renderV21OverviewTab(
  containerEl: HTMLElement,
  host: V21SettingsHost
): void {
  const panel = el(containerEl, "div", {
    cls: "pf-set-panel",
    attr: {
      role: "tabpanel",
      id: "pf-v21-panel-overview",
      "aria-labelledby": "pf-v21-tab-overview",
      "data-pf-testid": "v21-panel-overview",
    },
  });
  host.renderOverviewBody(panel);

  const helpSec = el(panel, "section", { cls: "pf-set-section" });
  const helpDisc = el(helpSec, "details", {
    cls: "pf-set-disclosure",
    attr: { "data-pf-testid": "v21-overview-help-disclosure" },
  });
  el(helpDisc, "summary", {
    text: host.isZh
      ? "帮助、诊断与版本说明"
      : "Help, diagnostics & release notes",
  });
  const helpBody = el(helpDisc, "div", { cls: "pf-set-disclosure-body" });
  let helpMounted = false;
  helpDisc.addEventListener("toggle", () => {
    if (helpDisc.open && !helpMounted) {
      helpMounted = true;
      host.renderHelpBody(helpBody);
    }
  });
}

/** Tab 2: Zotero (`zotero`) — strictly canonical Zotero SDK fields. */
export function renderV21ZoteroTab(
  containerEl: HTMLElement,
  host: V21SettingsHost
): void {
  const isZh = host.isZh;
  const s = host.settings;
  const panel = el(containerEl, "div", {
    cls: "pf-set-panel",
    attr: {
      role: "tabpanel",
      id: "pf-v21-panel-zotero",
      "aria-labelledby": "pf-v21-tab-zotero",
      "data-pf-testid": "v21-panel-zotero",
    },
  });

  const srcSec = createSection(
    panel,
    isZh ? "数据源与目录" : "Source & Data Directory"
  );

  // zotero_data_dir (stacked full-width path row so long Windows paths stay readable)
  const dirRow = createRow(srcSec, {
    label: isZh ? "Zotero 数据目录" : "Zotero data directory",
    desc: isZh
      ? "含 Zotero 数据库与 storage 文件夹的目录"
      : "Folder containing your Zotero database & storage",
    stacked: true,
    field: "zotero_data_dir",
  });
  dirRow.row.classList.add("is-path-row");
  const dirHead = dirRow.copy.ownerDocument.createElement("div");
  dirHead.className = "pf-set-key-head";
  dirRow.copy.insertBefore(dirHead, dirRow.copy.firstChild);
  const dirLabel = dirRow.copy.querySelector(".pf-set-row-label");
  if (dirLabel) dirHead.appendChild(dirLabel);
  const dirStatus = el(dirHead, "span", { cls: "pf-set-inline-status" });
  const dirInput = el(dirRow.ctrl, "input", {
    cls: "pf-set-input is-mono",
    attr: {
      type: "text",
      placeholder: isZh ? "留空自动探测" : "Auto-detect when blank",
      "data-pf-testid": "v21-zotero-dir-input",
    },
  }) as HTMLInputElement;
  dirInput.value = s.zotero_data_dir || "";
  let triggerCollectionsReload:
    | ((hint?: string, force?: boolean) => Promise<number>)
    | null = null;
  const commitDir = (next: string) => {
    const prev = s.zotero_data_dir || "";
    const trimmed = next.trim();
    void persistConfigField(host, "zotero_data_dir", trimmed, dirStatus, () => {
      dirInput.value = prev;
    }).then((ok) => {
      if (ok) {
        invalidateV21ClientCaches(host.getClient(), "zotero");
        host.rescanZotero();
        void triggerCollectionsReload?.(trimmed || undefined, true);
      }
    });
  };
  dirInput.addEventListener("change", () => commitDir(dirInput.value));
  const browseBtn = el(dirRow.ctrl, "button", {
    cls: "pf-set-btn",
    text: isZh ? "浏览" : "Browse",
    attr: { type: "button" },
  });
  browseBtn.addEventListener("click", () => {
    void host.pickFolder(dirRow.row).then((picked) => {
      if (picked) {
        dirInput.value = picked;
        commitDir(picked);
      }
    });
  });
  const rescanBtn = el(dirRow.ctrl, "button", {
    cls: "pf-set-btn is-ghost",
    text: isZh ? "重扫" : "Rescan",
    attr: { type: "button", "data-pf-testid": "v21-zotero-rescan" },
  }) as HTMLButtonElement;
  rescanBtn.addEventListener("click", () => {
    const typedDir = dirInput.value.trim();
    const cli = host.getClient();
    if (typedDir !== (s.zotero_data_dir || "").trim()) {
      s.zotero_data_dir = typedDir;
      void host.saveSettings();
      if (cli && typeof cli.configSet === "function") {
        void cli.configSet("zotero_data_dir", typedDir).catch(() => undefined);
      }
    }
    invalidateV21ClientCaches(cli, "zotero");
    rescanBtn.disabled = true;
    setInlineStatus(dirStatus, "idle", isZh ? "探测中…" : "Scanning…", true);
    if (!cli || typeof cli.zoteroDetect !== "function") {
      host.rescanZotero();
    }
    void (async () => {
      try {
        let hintDir = typedDir || undefined;
        let detectedTotal = 0;
        let detectedFound = false;
        let detectedCols: V21ZoteroCollectionItem[] = [];
        if (cli && typeof cli.zoteroDetect === "function") {
          const det = await cli.zoteroDetect(hintDir).catch(() => null);
          if (det?.found) {
            detectedFound = true;
            if (det.zotero_dir && !typedDir) {
              hintDir = det.zotero_dir;
              dirInput.value = det.zotero_dir;
              s.zotero_data_dir = det.zotero_dir;
              await host.saveSettings();
              if (typeof cli.configSet === "function") {
                await cli
                  .configSet("zotero_data_dir", det.zotero_dir)
                  .catch(() => undefined);
              }
            }
            if (typeof det.total_papers === "number") {
              detectedTotal = det.total_papers;
            }
            if (Array.isArray(det.collections) && det.collections.length > 0) {
              detectedCols = det.collections.map((c) => ({
                key: String(c.key || c.name || ""),
                name: String(c.name || ""),
                item_count: c.item_count,
                count: c.item_count,
                top_level: c.top_level,
              }));
            }
          }
        }
        const reloadedCount = triggerCollectionsReload
          ? await triggerCollectionsReload(hintDir, true)
          : detectedCols.length;
        if (reloadedCount === 0 && detectedCols.length > 0) {
          host.recordDetectedCollections?.(hintDir, detectedCols);
        }
        if (!dirStatus.isConnected) return;
        const count = Math.max(reloadedCount, detectedCols.length);
        if (detectedFound || count > 0) {
          setInlineStatus(
            dirStatus,
            "ok",
            isZh
              ? count > 0
                ? `已检测到 ${count} 个集合${detectedTotal > 0 ? ` · ${detectedTotal} 篇` : ""}`
                : `已检测到 Zotero${detectedTotal > 0 ? ` · ${detectedTotal} 篇` : ""}`
              : count > 0
                ? `${count} collections${detectedTotal > 0 ? ` · ${detectedTotal} papers` : ""}`
                : `Zotero detected${detectedTotal > 0 ? ` · ${detectedTotal} papers` : ""}`
          );
        } else {
          setInlineStatus(
            dirStatus,
            "warn",
            isZh ? "未检测到 Zotero 数据库" : "No Zotero DB detected"
          );
        }
      } catch (err) {
        if (!dirStatus.isConnected) return;
        setInlineStatus(
          dirStatus,
          "err",
          err instanceof Error ? err.message : String(err)
        );
      } finally {
        rescanBtn.disabled = false;
      }
    })();
  });

  // zotero_source_mode
  const modeRow = createRow(srcSec, {
    label: isZh ? "读取模式" : "Source mode",
    desc: isZh ? "本地直读（免插件）" : "Direct local read",
    field: "zotero_source_mode",
  });
  const modeStatus = el(modeRow.ctrl, "span", { cls: "pf-set-inline-status" });
  const curSourceMode: ZoteroSourceModeId =
    s.zotero_source_mode === "bbt" ? "bbt" : "sqlite";
  const modeSeg = createSegmentedControl<ZoteroSourceModeId>(
    modeRow.ctrl,
    [
      { value: "sqlite", label: isZh ? "本地直读" : "Direct Read" },
      { value: "bbt", label: isZh ? "JSON 导出" : "JSON Export" },
    ],
    curSourceMode,
    (next) => {
      modeSeg.setActive(next);
      void persistConfigField(
        host,
        "zotero_source_mode",
        next,
        modeStatus,
        () => modeSeg.setActive(curSourceMode)
      ).then((ok) => {
        if (ok) host.refresh();
      });
    },
    isZh ? "Zotero 读取模式" : "Zotero source mode",
    "v21-zotero-source-mode"
  );

  // Collections & domain_mode (sqlite mode only)
  if (curSourceMode === "sqlite") {
    const colSec = createSection(
      panel,
      isZh ? "集合范围与目录组织" : "Collections & Domain Layout"
    );

    const colRow = createRow(colSec, {
      label: isZh ? "同步集合" : "Selected collections",
      desc: isZh ? "留空同步全部集合" : "Blank syncs all collections",
      stacked: true,
      field: "zotero_selected_collections",
      testId: "v21-zotero-collections-row",
    });
    const colFilterInput = el(colRow.ctrl, "input", {
      cls: "pf-set-input pf-set-col-filter pf-is-hidden",
      attr: {
        type: "search",
        placeholder: isZh ? "筛选集合名称或路径…" : "Filter collections…",
        "aria-label": isZh ? "筛选 Zotero 集合" : "Filter Zotero collections",
        "data-pf-testid": "v21-zotero-collections-filter",
      },
    }) as HTMLInputElement;
    colFilterInput.hidden = true;
    const listWrap = el(colRow.ctrl, "div", { cls: "pf-set-col-list" });
    const colStatus = el(colRow.ctrl, "span", { cls: "pf-set-inline-status" });
    let allCols: V21ZoteroCollectionItem[] = [];

    const renderCols = (items: V21ZoteroCollectionItem[], filterQuery = "") => {
      allCols = items;
      const showFilter = items.length > 8;
      colFilterInput.classList.toggle("pf-is-hidden", !showFilter);
      colFilterInput.hidden = !showFilter;
      listWrap.textContent = "";
      if (items.length === 0) {
        el(listWrap, "div", {
          cls: "pf-set-note",
          text: isZh
            ? "未检测到集合，点击上方「重扫」或检查 Zotero 数据目录。"
            : "No collections detected yet. Click Rescan or check data directory.",
        });
        return;
      }
      const q = filterQuery.trim().toLowerCase();
      const filtered = q
        ? items.filter((c) => {
            const p = (c.path || c.name || "").toLowerCase();
            return p.includes(q) || c.name.toLowerCase().includes(q);
          })
        : items;
      if (filtered.length === 0) {
        el(listWrap, "div", {
          cls: "pf-set-note",
          text: isZh ? "无匹配集合" : "No matching collections",
        });
        return;
      }
      const selected = new Set(
        (Array.isArray(s.zotero_selected_collections)
          ? s.zotero_selected_collections
          : []
        ).filter((k) => k !== "*")
      );
      for (const col of filtered) {
        const fullPath = (col.path || col.name || "").trim();
        const segs = fullPath
          .split("/")
          .map((seg) => seg.trim())
          .filter(Boolean);
        const depth = q ? 0 : Math.min(5, Math.max(0, segs.length - 1));
        const displayName =
          q && segs.length > 1
            ? segs.join(" / ")
            : segs[segs.length - 1] || col.name;
        const label = el(listWrap, "label", {
          cls: depth > 0 ? "pf-set-col-item is-nested" : "pf-set-col-item",
          attr: fullPath ? { title: fullPath } : undefined,
        });
        if (depth > 0) {
          label.style.paddingLeft = `${8 + depth * 14}px`;
        }
        const left = el(label, "span", { cls: "pf-set-col-left" });
        const cb = el(left, "input", {
          attr: {
            type: "checkbox",
            "data-pf-col-key": col.key,
          },
        }) as HTMLInputElement;
        cb.checked = selected.has(col.key) || selected.has(col.name);
        el(left, "span", { cls: "pf-set-col-name", text: displayName });
        const count = col.item_count ?? col.paper_count ?? col.count;
        if (typeof count === "number") {
          el(label, "span", {
            cls: "pf-set-col-count pf-tnum",
            text: String(count),
          });
        }
        cb.addEventListener("change", () => {
          const prevSelected = Array.isArray(s.zotero_selected_collections)
            ? [...s.zotero_selected_collections]
            : [];
          const nextChecked = cb.checked;
          if (nextChecked) {
            selected.delete("*");
            selected.add(col.key);
          } else {
            selected.delete(col.key);
            selected.delete(col.name);
          }
          const nextArr = Array.from(selected);
          s.zotero_selected_collections = nextArr;
          void (async () => {
            setInlineStatus(
              colStatus,
              "idle",
              host.isZh ? "保存中…" : "Saving…"
            );
            try {
              const cli = host.getClient();
              if (cli && typeof cli.configSet === "function") {
                try {
                  await cli.configSet(
                    "zotero_selected_collections",
                    JSON.stringify(nextArr)
                  );
                } catch (cfgErr) {
                  const msg = String(
                    (cfgErr as { message?: unknown })?.message ?? cfgErr ?? ""
                  );
                  const code = String(
                    (cfgErr as { code?: unknown })?.code ?? ""
                  );
                  const isUninitializedVault =
                    code === "config.not_found" ||
                    /paperforge\.json|config\.not_found|not initialized/i.test(
                      `${code} ${msg}`
                    );
                  if (!isUninitializedVault) throw cfgErr;
                }
              }
              s.zotero_selected_collections = nextArr;
              await host.saveSettings();
              setInlineStatus(colStatus, "ok", host.isZh ? "已保存" : "Saved");
            } catch (err) {
              s.zotero_selected_collections = prevSelected;
              selected.clear();
              for (const k of prevSelected) {
                if (k !== "*") selected.add(k);
              }
              cb.checked = !nextChecked;
              const code = String((err as { code?: unknown })?.code ?? "");
              applyReactionToSlot(
                colStatus,
                {
                  code: code || undefined,
                  stage: "save",
                  hasInlineSlot: true,
                  rawMessage: (err as { message?: unknown })?.message ?? err,
                },
                host.isZh
              );
            }
          })();
        });
      }
    };
    colFilterInput.addEventListener("input", () => {
      renderCols(allCols, colFilterInput.value);
    });

    const cachedCols = host.getCachedCollections();
    renderCols(cachedCols);
    const loadCollections = async (
      hintDir?: string,
      force = false
    ): Promise<number> => {
      const cli = host.getClient();
      if (!cli || typeof cli.nativeZoteroCollections !== "function") return 0;
      const targetDir = hintDir ?? (s.zotero_data_dir || undefined);
      const mapped = await fetchZoteroCollectionsCached(cli, targetDir, force);
      if (!listWrap.isConnected || mapped.length === 0) return 0;
      host.recordDetectedCollections?.(targetDir, mapped);
      renderCols(mapped, colFilterInput.value);
      return mapped.length;
    };
    triggerCollectionsReload = loadCollections;
    const curDirTrimmed = (s.zotero_data_dir || "").trim();
    const cachedDirTrimmed = (host.getCachedCollectionsDir?.() || "").trim();
    const hasFreshHostCols =
      cachedCols.length > 0 &&
      (!curDirTrimmed || cachedDirTrimmed === curDirTrimmed);
    if (!hasFreshHostCols) {
      void loadCollections(undefined, false);
    }

    // domain_mode
    const domRow = createRow(colSec, {
      label: isZh ? "目录组织方式" : "Domain layout",
      desc: isZh
        ? "按顶级集合分目录或统一存放"
        : "Split by top collection or keep unified",
      field: "domain_mode",
    });
    const domStatus = el(domRow.ctrl, "span", { cls: "pf-set-inline-status" });
    const curDom: DomainModeId =
      s.domain_mode === "unified" ? "unified" : "per_collection";
    const domSeg = createSegmentedControl<DomainModeId>(
      domRow.ctrl,
      [
        {
          value: "per_collection",
          label: isZh ? "按集合分目录" : "Per collection",
        },
        { value: "unified", label: isZh ? "统一目录" : "Unified" },
      ],
      curDom,
      (next) => {
        domSeg.setActive(next);
        void persistConfigField(host, "domain_mode", next, domStatus, () =>
          domSeg.setActive(curDom)
        );
      },
      isZh ? "目录组织方式" : "Domain layout",
      "v21-domain-mode"
    );
  }

  // journal_metrics_mode + conditional EasyScholar keyring key
  const metricsSec = createSection(
    panel,
    isZh ? "期刊指标" : "Journal Metrics"
  );
  const jmRow = createRow(metricsSec, {
    label: isZh ? "指标来源" : "Metrics source",
    desc: isZh
      ? "本地离线始终可用，EasyScholar 补充 IF"
      : "Offline metrics included; EasyScholar adds IF",
    field: "journal_metrics_mode",
  });
  const jmStatus = el(jmRow.ctrl, "span", { cls: "pf-set-inline-status" });
  const curJm: JournalMetricsModeId =
    s.journal_metrics_mode === "easyscholar"
      ? "easyscholar"
      : s.journal_metrics_mode === "local_only"
        ? "local_only"
        : "auto";
  const jmSeg = createSegmentedControl<JournalMetricsModeId>(
    jmRow.ctrl,
    [
      { value: "auto", label: isZh ? "自动" : "Auto" },
      { value: "easyscholar", label: "EasyScholar" },
      { value: "local_only", label: isZh ? "仅本地" : "Local only" },
    ],
    curJm,
    (next) => {
      jmSeg.setActive(next);
      void persistConfigField(
        host,
        "journal_metrics_mode",
        next,
        jmStatus,
        () => jmSeg.setActive(curJm)
      ).then((ok) => {
        if (ok) host.refresh();
      });
    },
    isZh ? "期刊指标来源" : "Journal metrics source",
    "v21-journal-metrics-mode"
  );

  // EasyScholar key shown ONLY when journal_metrics_mode !== "local_only"
  if (curJm !== "local_only") {
    renderKeyringSecretRow(metricsSec, host, {
      kind: "easyscholar",
      label: isZh ? "EasyScholar 密钥" : "EasyScholar API Key",
      configuredFlag: "_easyscholar_configured",
      placeholderUnset: isZh
        ? "输入 EasyScholar secretKey…"
        : "Enter EasyScholar key…",
      testIdPrefix: "v21-easyscholar-key",
      keyUrl: KEY_URLS.easyscholar,
      onTest: (slot, inputVal) =>
        runProviderProbe(host, slot, {
          service: "easyscholar",
          provider: "easyscholar",
          apiKey: inputVal || undefined,
        }),
    });
  }

  // Action row (inside its own grouped section)
  const syncSec = createSection(panel, isZh ? "同步" : "Sync");
  const actRow = createRow(syncSec, {
    label: isZh ? "同步文献" : "Sync library",
    desc: isZh
      ? "保存设置并增量同步 Zotero"
      : "Apply settings & run incremental sync",
  });
  const syncState = host.getLibrarySyncState?.();
  const isSyncRunning = syncState?.operation === "running";
  const saveSyncBtn = el(actRow.ctrl, "button", {
    cls: "pf-set-btn is-primary",
    text: isSyncRunning
      ? isZh
        ? "同步中…"
        : "Syncing…"
      : isZh
        ? "保存并同步"
        : "Save & Sync",
    attr: { type: "button", "data-pf-testid": "v21-zotero-save-sync" },
  }) as HTMLButtonElement;
  saveSyncBtn.disabled = isSyncRunning;
  const syncNowBtn = el(actRow.ctrl, "button", {
    cls: "pf-set-btn",
    text: isZh ? "立即同步" : "Sync now",
    attr: { type: "button", "data-pf-testid": "v21-zotero-sync-now" },
  }) as HTMLButtonElement;
  syncNowBtn.disabled = isSyncRunning;
  const syncStatus = el(actRow.ctrl, "span", {
    cls: "pf-set-inline-status",
    attr: {
      role: "status",
      "aria-live": "polite",
      "data-pf-testid": "v21-zotero-sync-status",
    },
  });
  if (syncState) {
    if (syncState.operation === "running") {
      setInlineStatus(
        syncStatus,
        "idle",
        syncState.feedback || (isZh ? "正在同步…" : "Syncing…"),
        true
      );
    } else if (syncState.operation === "failed") {
      const msg =
        [syncState.feedback, syncState.detail].filter(Boolean).join(" · ") ||
        (isZh ? "同步失败，请检查 Zotero 目录" : "Sync failed");
      setInlineStatus(syncStatus, "err", msg);
    } else if (syncState.feedback) {
      setInlineStatus(syncStatus, "ok", syncState.feedback);
    }
  }
  saveSyncBtn.addEventListener("click", () => {
    setInlineStatus(
      syncStatus,
      "idle",
      isZh ? "正在保存并同步…" : "Saving & syncing…",
      true
    );
    host.applyLibraryAndSync();
  });
  syncNowBtn.addEventListener("click", () => {
    setInlineStatus(syncStatus, "idle", isZh ? "正在同步…" : "Syncing…", true);
    host.runManualSync();
  });
}

/** Tab 3: 解析与检索 (`ocr_embed`) — STRICTLY SDK-aligned, ZERO ghost switches! */
export function renderV21OcrEmbedTab(
  containerEl: HTMLElement,
  host: V21SettingsHost
): void {
  const isZh = host.isZh;
  const s = host.settings;
  const panel = el(containerEl, "div", {
    cls: "pf-set-panel",
    attr: {
      role: "tabpanel",
      id: "pf-v21-panel-ocr_embed",
      "aria-labelledby": "pf-v21-tab-ocr_embed",
      "data-pf-testid": "v21-panel-ocr-embed",
    },
  });

  // ── Section 1: OCR ──
  const ocrSec = createSection(
    panel,
    isZh ? "文献解析" : "Document Parsing",
    "v21-ocr-section"
  );

  const curOcrRaw = readStringSetting(s, "ocr_provider", "paddleocr");
  const hasLocalOcrRs =
    host.getKernelState()?.engine_capabilities?.ocr_rs?.available === true;
  let activeOcr: "native_pdf" | "paddleocr" | "mineru" =
    curOcrRaw === "mineru"
      ? "mineru"
      : curOcrRaw === "native_pdf" && hasLocalOcrRs
        ? "native_pdf"
        : "paddleocr";

  const provRow = createRow(ocrSec, {
    label: isZh ? "OCR 解析引擎" : "OCR provider",
    desc: hasLocalOcrRs
      ? isZh
        ? "本地离线支持原生 PDF 文本/版面提取（免密钥）；扫描件与复杂公式可选 PaddleOCR / MinerU"
        : "Local offline extracts native PDF text/layout (no key); use PaddleOCR / MinerU for scans or formulas"
      : undefined,
    field: "ocr_provider",
  });
  if (host.openQuickGuide || host.openQuickKey) {
    const descEl =
      provRow.copy.querySelector<HTMLElement>(".pf-set-row-desc") ??
      el(provRow.copy, "div", { cls: "pf-set-row-desc" });
    const inlineHelp = el(descEl, "button", {
      cls: "pf-help-link pf-set-inline-guide-link",
      text: isZh
        ? " 如何选择 / 免费获取令牌 ↗"
        : " How to choose / free token ↗",
      attr: {
        type: "button",
        "data-pf-testid": "ocr-open-quick-guide",
      },
    }) as HTMLButtonElement;
    inlineHelp.addEventListener("click", () => {
      if (host.openQuickGuide) {
        host.openQuickGuide("ocr");
      } else {
        host.openQuickKey?.();
      }
    });
  }
  const provStatus = el(provRow.ctrl, "span", { cls: "pf-set-inline-status" });
  const provSegSlot = el(provRow.ctrl, "div", {
    cls: "pf-v21-ocr-seg-slot",
  });
  const ocrProviderOptions: {
    value: "native_pdf" | "paddleocr" | "mineru";
    label: string;
    testId: string;
  }[] = [
    ...(hasLocalOcrRs
      ? [
          {
            value: "native_pdf" as const,
            label: isZh ? "本地离线（免密钥）" : "Local offline (no key)",
            testId: "v21-ocr-provider-native_pdf",
          },
        ]
      : []),
    {
      value: "paddleocr",
      label: "PaddleOCR",
      testId: "v21-ocr-provider-paddleocr",
    },
    { value: "mineru", label: "MinerU", testId: "v21-ocr-provider-mineru" },
  ];
  const selectOcrProvider = (next: "native_pdf" | "paddleocr" | "mineru") => {
    const prevOcr = activeOcr;
    activeOcr = next;
    provSeg.setActive(next);
    void persistConfigField(host, "ocr_provider", next, provStatus, () => {
      activeOcr = prevOcr;
      provSeg.setActive(prevOcr);
    }).then((ok) => {
      if (ok) host.refresh();
    });
  };
  const provSeg = createSegmentedControl<"native_pdf" | "paddleocr" | "mineru">(
    provSegSlot,
    ocrProviderOptions,
    activeOcr,
    selectOcrProvider,
    isZh ? "OCR 解析引擎" : "OCR provider",
    "v21-ocr-provider-seg"
  );

  // If kernelState was not cached yet on cold open to Tab 3, detect ocr_rs
  // asynchronously and mount the local offline option in-place via single-source
  // prependOption so active state stays strictly mutually exclusive without jump.
  if (!hasLocalOcrRs) {
    const cli = host.getClient();
    if (cli && typeof cli.kernelState === "function") {
      void fetchKernelStateCached(cli)
        .then((nextKs) => {
          if (!provSeg.root.isConnected || !nextKs) return;
          host.setKernelState?.(nextKs);
          if (nextKs.engine_capabilities?.ocr_rs?.available !== true) return;
          const isNativeActive = curOcrRaw === "native_pdf";
          if (isNativeActive) {
            activeOcr = "native_pdf";
          }
          provSeg.prependOption(
            {
              value: "native_pdf",
              label: isZh ? "本地离线（免密钥）" : "Local offline (no key)",
              testId: "v21-ocr-provider-native_pdf",
            },
            isNativeActive
          );
          if (isNativeActive) {
            host.refresh();
          }
        })
        .catch(() => undefined);
    }
  }

  if (activeOcr === "native_pdf") {
    const localOcrRow = createRow(ocrSec, {
      label: isZh ? "本地离线解析（免密钥）" : "Local offline parsing (no key)",
      desc: isZh
        ? "使用内置本地解析引擎提取 PDF 文本与版面，零 API 密钥费用；若遇到扫描件 PDF 或复杂公式，可切换至 PaddleOCR 或 MinerU。"
        : "Extracts PDF text and layout locally with zero API key cost. For scanned PDFs or complex equations, switch to PaddleOCR or MinerU.",
      testId: "v21-ocr-local-info-row",
    });
    const localOcrStatus = el(localOcrRow.ctrl, "span", {
      cls: "pf-set-inline-status",
      attr: { "data-pf-testid": "v21-ocr-local-status" },
    });
    setInlineStatus(
      localOcrStatus,
      "ok",
      isZh ? "免密钥 · 已就绪" : "No key · Ready"
    );
  } else {
    // Unified API key row (PaddleOCR / MinerU)
    renderKeyringSecretRow(ocrSec, host, {
      kind: "ocr",
      label:
        activeOcr === "mineru"
          ? isZh
            ? "MinerU API 密钥"
            : "MinerU API Key"
          : isZh
            ? "PaddleOCR API 密钥"
            : "PaddleOCR API Key",
      configuredFlag: "_paddleocr_configured",
      providerId: activeOcr,
      providerMetaKey: "_ocr_configured_provider",
      placeholderUnset:
        activeOcr === "mineru"
          ? isZh
            ? "输入 MinerU Token…"
            : "Enter MinerU token…"
          : isZh
            ? "输入 PaddleOCR API Key…"
            : "Enter PaddleOCR API key…",
      testIdPrefix: "v21-ocr-key",
      keyUrl: activeOcr === "mineru" ? KEY_URLS.mineru : KEY_URLS.paddleocr,
      onTest: (slot, inputVal) =>
        runProviderProbe(host, slot, {
          service: "ocr",
          provider: activeOcr,
          baseUrl:
            activeOcr === "paddleocr"
              ? s.paddleocr_job_url || undefined
              : undefined,
          model:
            activeOcr === "paddleocr"
              ? s.paddleocr_model || undefined
              : undefined,
          apiKey: inputVal || undefined,
          fallback: async () => {
            const cli = host.getClient();
            if (!cli || typeof cli.ocrTestConnection !== "function")
              return false;
            try {
              const res = await cli.ocrTestConnection();
              if (res?.passed) {
                setInlineStatus(slot, "ok", isZh ? "已连通" : "Connected");
              } else {
                applyReactionToSlot(
                  slot,
                  {
                    stage: "test",
                    hasInlineSlot: true,
                    rawMessage:
                      res?.error ||
                      res?.fix ||
                      (isZh ? "连接未通过" : "Test failed"),
                  },
                  isZh
                );
              }
              return true;
            } catch (err) {
              applyReactionToSlot(
                slot,
                {
                  code:
                    String((err as { code?: unknown })?.code ?? "") ||
                    undefined,
                  stage: "test",
                  hasInlineSlot: true,
                  rawMessage: host.formatConnectionError(
                    String((err as { message?: unknown })?.message ?? err),
                    "ocr"
                  ),
                },
                isZh
              );
              return true;
            }
          },
        }),
    });

    // Conditional provider-specific row
    if (activeOcr === "paddleocr") {
      const modelRow = createRow(ocrSec, {
        label: isZh ? "PaddleOCR 模型" : "PaddleOCR model",
        desc: isZh ? "默认 PaddleOCR-VL-1.6" : "Default: PaddleOCR-VL-1.6",
        field: "paddleocr_model",
        testId: "v21-paddleocr-model-row",
      });
      const mInput = el(modelRow.ctrl, "input", {
        cls: "pf-set-input is-mono pf-input-compact",
        attr: {
          type: "text",
          placeholder: "PaddleOCR-VL-1.6",
          "data-pf-testid": "v21-paddleocr-model-input",
        },
      }) as HTMLInputElement;
      mInput.value = s.paddleocr_model || "PaddleOCR-VL-1.6";
      const mStatus = el(modelRow.ctrl, "span", {
        cls: "pf-set-inline-status",
      });
      mInput.addEventListener("change", () => {
        const prev = s.paddleocr_model || "PaddleOCR-VL-1.6";
        void persistConfigField(
          host,
          "paddleocr_model",
          mInput.value.trim() || "PaddleOCR-VL-1.6",
          mStatus,
          () => {
            mInput.value = prev;
          }
        );
      });

      const urlDisc = el(ocrSec, "details", {
        cls: "pf-set-disclosure",
        attr: { "data-pf-testid": "v21-paddleocr-url-disclosure" },
      });
      el(urlDisc, "summary", {
        text: isZh
          ? "高级：自定义接口地址（普通用户无需修改）"
          : "Advanced: Custom endpoint URL",
      });
      const urlBody = el(urlDisc, "div", { cls: "pf-set-disclosure-body" });
      const uRow = createRow(urlBody, {
        label: isZh ? "自定义 Job URL" : "Custom Job URL",
        desc: isZh ? "仅自建或代理时修改" : "Self-hosted or proxy only",
        field: "paddleocr_job_url",
      });
      const uInput = el(uRow.ctrl, "input", {
        cls: "pf-set-input is-mono",
        attr: {
          type: "text",
          placeholder: "https://paddleocr.aistudio-app.com/api/v2/ocr/jobs",
          "data-pf-testid": "v21-paddleocr-url-input",
        },
      }) as HTMLInputElement;
      uInput.value = s.paddleocr_job_url || "";
      const uStatus = el(uRow.ctrl, "span", { cls: "pf-set-inline-status" });
      uInput.addEventListener("change", () => {
        const prev = s.paddleocr_job_url || "";
        void persistConfigField(
          host,
          "paddleocr_job_url",
          uInput.value.trim(),
          uStatus,
          () => {
            uInput.value = prev;
          }
        );
      });
    } else {
      const modeRaw = readStringSetting(s, "mineru_ocr_mode", "auto");
      const curMode: MineruOcrModeId =
        modeRaw === "txt" ? "txt" : modeRaw === "ocr" ? "ocr" : "auto";
      const mmRow = createRow(ocrSec, {
        label: isZh ? "MinerU 解析模式" : "MinerU OCR mode",
        desc: isZh
          ? "自动、纯文本层或强制 OCR"
          : "Auto, text layer, or forced OCR",
        field: "mineru_ocr_mode",
        testId: "v21-mineru-mode-row",
      });
      const mmStatus = el(mmRow.ctrl, "span", { cls: "pf-set-inline-status" });
      const mmSeg = createSegmentedControl<MineruOcrModeId>(
        mmRow.ctrl,
        [
          { value: "auto", label: isZh ? "自动 (auto)" : "auto" },
          { value: "txt", label: isZh ? "文本 (txt)" : "txt" },
          { value: "ocr", label: "ocr" },
        ],
        curMode,
        (next) => {
          mmSeg.setActive(next);
          void persistConfigField(host, "mineru_ocr_mode", next, mmStatus, () =>
            mmSeg.setActive(curMode)
          );
        },
        isZh ? "MinerU 解析模式" : "MinerU OCR mode",
        "v21-mineru-mode-seg"
      );
    }
  }

  // ── Section 2: Embedding ──
  const embSec = createSection(
    panel,
    isZh ? "语义检索" : "Semantic Search",
    "v21-embed-section"
  );

  // Unified provider switcher: Local ONNX + remote presets + merged Custom / Ollama
  const rawVecProv = String(s.vector_db_provider_type || "");
  const curBaseStr = String(s.vector_db_api_base || "");
  const hasEmbedCompanion =
    host.getKernelState()?.engine_capabilities?.embed?.available === true;
  const isUnconfiguredBlankEmbed =
    !s._vector_db_configured &&
    !curBaseStr.trim() &&
    !s.local_embedding_enabled &&
    !explicitRemoteEmbedSettings.has(s) &&
    (!rawVecProv || rawVecProv === "openai_sdk");
  const isLocalVec =
    rawVecProv === "onnx_local" ||
    (!rawVecProv && Boolean(s.local_embedding_enabled)) ||
    (isUnconfiguredBlankEmbed && hasEmbedCompanion);
  const matchedEmbedPreset =
    EMBED_PROVIDER_PRESETS.find(
      (p) => p.baseUrl && curBaseStr.startsWith(p.baseUrl)
    ) ?? EMBED_PROVIDER_PRESETS[EMBED_PROVIDER_PRESETS.length - 1];
  const activeEmbedChoice = isLocalVec ? "onnx_local" : matchedEmbedPreset.id;

  const vecRow = createRow(embSec, {
    label: isZh ? "服务商" : "Provider",
    field: "vector_db_provider_type",
  });
  const vecStatus = el(vecRow.ctrl, "span", { cls: "pf-set-inline-status" });
  const vecChoices = [
    {
      value: "onnx_local",
      label: isZh ? "本地离线" : "Local",
      testId: "v21-vec-provider-onnx_local",
    },
    ...EMBED_PROVIDER_PRESETS.map((p) => ({
      value: p.id,
      label: isZh ? p.labelZh : p.labelEn,
      testId: `v21-embed-preset-${p.id}`,
    })),
  ];
  const vecSelect = el(vecRow.ctrl, "select", {
    cls: "pf-set-select pf-input-compact",
    attr: {
      "aria-label": isZh ? "向量服务商" : "Embedding provider",
      "data-pf-testid": "v21-vec-provider-select",
    },
  }) as HTMLSelectElement;
  for (const choice of vecChoices) {
    const opt = el(vecSelect, "option", {
      text: choice.label,
      attr: { "data-pf-testid": choice.testId },
    });
    opt.value = choice.value;
  }
  vecSelect.value = activeEmbedChoice;
  const setVecActive = (val: string) => {
    vecSelect.value = val;
  };
  vecSelect.addEventListener("change", () => {
    const next = vecSelect.value;
    const prevEmbedChoice = activeEmbedChoice;
    const draftKeyInput = embSec.querySelector<HTMLInputElement>(
      '[data-pf-testid="v21-embed-key-input"]'
    );
    const hasUnsavedDraft = Boolean(draftKeyInput?.value.trim());
    if (next === "onnx_local") {
      explicitRemoteEmbedSettings.delete(s);
      void (async () => {
        const ok1 = await persistConfigField(
          host,
          "vector_db_provider_type",
          "onnx_local",
          vecStatus,
          () => {
            setVecActive(prevEmbedChoice);
          }
        );
        if (!ok1) return;
        const ok2 = await persistConfigField(
          host,
          "local_embedding_enabled",
          true,
          vecStatus
        );
        if (!ok2) return;
        host.refresh();
      })();
      return;
    }
    explicitRemoteEmbedSettings.add(s);
    const preset =
      EMBED_PROVIDER_PRESETS.find((p) => p.id === next) ??
      EMBED_PROVIDER_PRESETS[EMBED_PROVIDER_PRESETS.length - 1];
    void (async () => {
      const ok1 = await persistConfigField(
        host,
        "vector_db_provider_type",
        "openai_sdk",
        vecStatus,
        () => {
          setVecActive(prevEmbedChoice);
        }
      );
      if (!ok1) return;
      const ok2 = await persistConfigField(
        host,
        "local_embedding_enabled",
        false,
        vecStatus
      );
      if (!ok2) return;
      if (preset.baseUrl) {
        const ok3 = await persistConfigField(
          host,
          "vector_db_api_base",
          preset.baseUrl,
          vecStatus
        );
        if (!ok3) return;
        const ok4 = await persistConfigField(
          host,
          "vector_db_api_model",
          preset.model,
          vecStatus
        );
        if (!ok4) return;
      }
      if (hasUnsavedDraft) {
        setInlineStatus(
          vecStatus,
          "warn",
          isZh
            ? "已切换服务商，请先保存或重新输入未保存的密钥"
            : "Provider switched — re-enter unsaved key draft if needed"
        );
        return;
      }
      host.refresh();
    })();
  });

  // Local ONNX model status + one-click install (ONLY shown when Local Offline is active!)
  let localStatus: HTMLElement | null = null;
  let embedInstallBtn: HTMLButtonElement | null = null;
  if (isLocalVec) {
    const localRow = createRow(embSec, {
      label: isZh ? "本地向量模型" : "Local embedding model",
      desc: isZh
        ? "离线运行，无需 API 费用"
        : "Runs offline with zero API cost",
      testId: "v21-local-embed-row",
    });
    localStatus = el(localRow.ctrl, "span", {
      cls: "pf-set-inline-status",
      attr: { "data-pf-testid": "v21-local-embed-status" },
    });
    embedInstallBtn = el(localRow.ctrl, "button", {
      cls: "pf-set-btn pf-is-hidden",
      text: isZh ? "安装组件" : "Install",
      attr: { type: "button", "data-pf-testid": "v21-embed-install-btn" },
    }) as HTMLButtonElement;
    embedInstallBtn.hidden = true;
    const setEmbedInstallVisible = (show: boolean) => {
      if (!embedInstallBtn) return;
      embedInstallBtn.classList.toggle("pf-is-hidden", !show);
      embedInstallBtn.hidden = !show;
    };
    embedInstallBtn.addEventListener("click", () => {
      const installer =
        host.installCompanionBinary ??
        ((id: "embed" | "ocr" | "fetch" | "trans") =>
          ensureCompanionBinaryById(id, { forceCheck: true }));
      embedInstallBtn!.disabled = true;
      setInlineStatus(
        localStatus!,
        "idle",
        isZh ? "正在安装本地模型…" : "Installing local model…"
      );
      void installer("embed")
        .then((installedPath) => {
          if (!localStatus?.isConnected) return;
          if (installedPath) {
            invalidateV21ClientCaches(host.getClient(), "kernel");
            invalidateV21ClientCaches(host.getClient(), "embed");
            setEmbedInstallVisible(false);
            setInlineStatus(
              localStatus,
              "idle",
              isZh
                ? "组件已安装，正在校验模型…"
                : "Component installed, verifying model…",
              true
            );
            const cli = host.getClient();
            if (cli && typeof cli.nativeEmbedStatus === "function") {
              void cli
                .nativeEmbedStatus()
                .then((st) => {
                  if (!localStatus?.isConnected) return;
                  if (st?.available === true) {
                    setInlineStatus(
                      localStatus,
                      "ok",
                      isZh ? "已就绪" : "Ready"
                    );
                  } else {
                    setInlineStatus(
                      localStatus,
                      "warn",
                      isZh
                        ? "已安装组件，模型待下载"
                        : "Installed — model pending"
                    );
                  }
                })
                .catch(() => undefined);
            }
          } else {
            setInlineStatus(
              localStatus,
              "err",
              isZh
                ? "安装未完成，请稍后重试或检查代理"
                : "Install failed — retry or check proxy"
            );
          }
        })
        .catch((err) => {
          if (!localStatus?.isConnected) return;
          applyReactionToSlot(
            localStatus,
            {
              stage: "general",
              hasInlineSlot: true,
              rawMessage: err,
            },
            isZh
          );
        })
        .finally(() => {
          if (embedInstallBtn) embedInstallBtn.disabled = false;
        });
    });
  }

  // Conditional remote embedding fields (HIDDEN when onnx_local is active!)
  if (!isLocalVec) {
    renderUnifiedProviderCard(embSec, host, {
      service: "embed",
      kind: "embedding",
      preset: matchedEmbedPreset,
      baseField: "vector_db_api_base",
      modelField: "vector_db_api_model",
      configuredFlag: "_vector_db_configured",
      testIdPrefix: "v21-embed",
      baseRowTestId: "v21-embed-remote-base-row",
      modelRowTestId: "v21-embed-remote-model-row",
      baseTestId: "v21-embed-api-base-input",
      modelTestId: "v21-embed-api-model-input",
      keyLabel: isZh ? "API 密钥" : "API Key",
      modelLabel: isZh ? "向量模型" : "Embedding model",
      onFallbackTest: async (slot) => {
        const cli = host.getClient();
        if (!cli || typeof cli.embedTestConnection !== "function") return false;
        try {
          const res = await cli.embedTestConnection();
          setInlineStatus(
            slot,
            "ok",
            `${res.dimension}d · ${res.latency_ms} ms`
          );
          return true;
        } catch (err) {
          applyReactionToSlot(
            slot,
            {
              code:
                String((err as { code?: unknown })?.code ?? "") || undefined,
              stage: "test",
              hasInlineSlot: true,
              rawMessage: host.formatConnectionError(
                String((err as { message?: unknown })?.message ?? err),
                "embed"
              ),
            },
            isZh
          );
          return true;
        }
      },
    });
  }

  // Real index count + rebuild action row
  const idxRow = createRow(embSec, {
    label: isZh ? "向量索引状态" : "Vector index",
    desc: isZh ? "当前索引条目数" : "Current indexed entries",
    testId: "v21-embed-index-row",
  });
  const idxStatus = el(idxRow.ctrl, "span", {
    cls: "pf-set-inline-status",
    attr: { "data-pf-testid": "v21-embed-index-count" },
  });
  setInlineStatus(idxStatus, "idle", isZh ? "检查中…" : "Checking…");
  if (host.rebuildVectorIndex) {
    const rbBtn = el(idxRow.ctrl, "button", {
      cls: "pf-set-btn",
      text: isZh ? "重建索引" : "Rebuild index",
      attr: { type: "button", "data-pf-testid": "v21-embed-rebuild-btn" },
    }) as HTMLButtonElement;
    rbBtn.addEventListener("click", () => {
      rbBtn.disabled = true;
      setInlineStatus(idxStatus, "idle", isZh ? "重建中…" : "Rebuilding…");
      void host.rebuildVectorIndex!()
        .then((res) => {
          invalidateV21ClientCaches(host.getClient(), "embed");
          setInlineStatus(idxStatus, res.ok ? "ok" : "err", res.message);
        })
        .catch((err) => {
          applyReactionToSlot(
            idxStatus,
            {
              stage: "general",
              hasInlineSlot: true,
              rawMessage: err,
            },
            isZh
          );
        })
        .finally(() => {
          rbBtn.disabled = false;
        });
    });
  }

  // Hydrate real embed status & latency (cached 3s + strictly sequential, never firing dual RPCs 1ms apart)
  const cli = host.getClient();
  if (cli) {
    const paintLocalEmbed = (st: Record<string, unknown> | null) => {
      if (!st || !localStatus?.isConnected) return;
      if (st.available) {
        const ms =
          typeof st.latency_ms === "number" ? ` · ${st.latency_ms} ms` : "";
        setInlineStatus(localStatus, "ok", `${isZh ? "已就绪" : "Ready"}${ms}`);
        if (embedInstallBtn) {
          embedInstallBtn.classList.add("pf-is-hidden");
          embedInstallBtn.hidden = true;
        }
      } else {
        setInlineStatus(
          localStatus,
          "idle",
          isZh ? "未安装本地模型" : "Not installed"
        );
        if (embedInstallBtn) {
          embedInstallBtn.classList.remove("pf-is-hidden");
          embedInstallBtn.hidden = false;
        }
      }
    };
    const hasIndexPayload = (st: Record<string, unknown> | null): boolean => {
      if (!st) return false;
      return (
        typeof st.valid_total_chunks === "number" ||
        typeof st.total_chunks === "number" ||
        typeof st.vector_count === "number" ||
        typeof st.indexed_papers === "number" ||
        typeof st.paper_count_index === "number" ||
        typeof st.vector_state === "string" ||
        typeof st.embed_db_exists === "boolean"
      );
    };
    const paintIndexStatus = (st: Record<string, unknown> | null) => {
      if (!st || !idxStatus.isConnected) return;
      const cnt =
        (typeof st.valid_total_chunks === "number"
          ? st.valid_total_chunks
          : undefined) ??
        (typeof st.total_chunks === "number" ? st.total_chunks : undefined) ??
        (typeof st.vector_count === "number" ? st.vector_count : undefined) ??
        (typeof st.indexed_papers === "number"
          ? st.indexed_papers
          : undefined) ??
        (typeof st.paper_count_index === "number"
          ? st.paper_count_index
          : undefined);
      if (typeof cnt === "number" && cnt > 0) {
        const formattedCnt = cnt.toLocaleString();
        setInlineStatus(
          idxStatus,
          "ok",
          isZh ? `已索引 ${formattedCnt} 段` : `${formattedCnt} vectors indexed`
        );
      } else if (st.vector_state === "ready" || st.embed_db_exists) {
        setInlineStatus(idxStatus, "ok", isZh ? "已就绪" : "Ready");
      } else if (st.vector_state === "stale") {
        setInlineStatus(
          idxStatus,
          "warn",
          isZh ? "待增量更新" : "Update pending"
        );
      } else {
        setInlineStatus(
          idxStatus,
          "idle",
          isZh ? "索引待建立" : "Ready to index"
        );
      }
    };

    // Frame-0 paint from warm cache if already available
    const warm = embedStatusCacheByClient.get(cli);
    if (isLocalVec && warm?.nativeStatus) {
      paintLocalEmbed(warm.nativeStatus);
      if (hasIndexPayload(warm.nativeStatus)) {
        paintIndexStatus(warm.nativeStatus);
      }
    }
    if (warm?.embedStatus) {
      paintIndexStatus(warm.embedStatus);
    }

    void (async () => {
      let nativeSt: Record<string, unknown> | null = null;
      if (
        isLocalVec &&
        localStatus &&
        typeof cli.nativeEmbedStatus === "function"
      ) {
        nativeSt = await fetchNativeEmbedStatusCached(cli);
        paintLocalEmbed(nativeSt);
        if (hasIndexPayload(nativeSt)) {
          paintIndexStatus(nativeSt);
          return;
        }
      }
      if (typeof cli.embedStatus === "function") {
        const embSt = await fetchEmbedStatusCached(cli);
        if (embSt) {
          paintIndexStatus(embSt);
        } else if (idxStatus.isConnected) {
          setInlineStatus(idxStatus, "idle", isZh ? "离线" : "Offline");
        }
      }
    })();
  }
}

/** Tab 4: 阅读与翻译 (`reading_trans`) — viewer prefs + PaperForge-trans SDK fields. */
export function renderV21ReadingTransTab(
  containerEl: HTMLElement,
  host: V21SettingsHost
): void {
  const isZh = host.isZh;
  const s = host.settings;
  const panel = el(containerEl, "div", {
    cls: "pf-set-panel",
    attr: {
      role: "tabpanel",
      id: "pf-v21-panel-reading_trans",
      "aria-labelledby": "pf-v21-tab-reading_trans",
      "data-pf-testid": "v21-panel-reading-trans",
    },
  });

  // ── Section 1: PDF Viewer preferences ──
  const pdfSec = createSection(
    panel,
    isZh ? "PDF 阅读" : "PDF Reader",
    "v21-pdf-prefs-section"
  );

  const darkRow = createRow(pdfSec, {
    label: isZh ? "默认护眼暗色阅读" : "Default eye-care dark reading",
    desc: isZh
      ? "反转纸面背景，保留插图原色"
      : "Inverts paper background while preserving figure colors",
    field: "pdf_dark_mode_default",
  });
  const darkToggle = el(darkRow.ctrl, "input", {
    cls: "pf-switch",
    attr: {
      type: "checkbox",
      role: "switch",
      "data-pf-testid": "v21-pdf-dark-default",
    },
  }) as HTMLInputElement;
  darkToggle.checked = Boolean(
    (s as Record<string, unknown>).pdf_dark_mode_default
  );
  darkToggle.addEventListener("change", () => {
    writeSetting(s, "pdf_dark_mode_default", darkToggle.checked);
    void host.saveSettings();
  });

  const hlRow = createRow(pdfSec, {
    label: isZh ? "默认高亮色" : "Default highlight color",
    desc: isZh ? "新建批注的初始色" : "Initial color for new highlights",
    field: "pdf_default_highlight_color",
  });
  const swatches = el(hlRow.ctrl, "div", { cls: "pf-set-swatches" });
  const curColor = readStringSetting(
    s,
    "pdf_default_highlight_color",
    "yellow"
  );
  const swatchBtns: HTMLButtonElement[] = [];
  for (const sw of HIGHLIGHT_SWATCHES) {
    const b = el(swatches, "button", {
      cls: `pf-set-swatch${curColor === sw.id ? " is-active" : ""}`,
      attr: {
        type: "button",
        "data-color": sw.id,
        "aria-label": isZh ? sw.labelZh : sw.labelEn,
        "aria-pressed": String(curColor === sw.id),
        "data-pf-testid": `v21-highlight-swatch-${sw.id}`,
      },
    }) as HTMLButtonElement;
    swatchBtns.push(b);
    b.addEventListener("click", () => {
      for (const other of swatchBtns) {
        const on = other === b;
        other.classList.toggle("is-active", on);
        other.setAttribute("aria-pressed", String(on));
      }
      writeSetting(s, "pdf_default_highlight_color", sw.id);
      void host.saveSettings();
    });
  }

  // ── Section 2: Translation ──
  const trSec = createSection(
    panel,
    isZh ? "双语翻译" : "Translation",
    "v21-trans-section"
  );

  const trStatusRow = createRow(trSec, {
    label: isZh ? "本地翻译引擎" : "Translation engine",
    desc: isZh
      ? "原位排版双语对照 · 0 ms 切换"
      : "Native PDF typesetting · 0 ms flip",
    testId: "v21-trans-status-row",
  });
  const trStatusSlot = el(trStatusRow.ctrl, "span", {
    cls: "pf-set-inline-status",
    attr: { "data-pf-testid": "v21-trans-companion-status" },
  });
  const trInstallBtn = el(trStatusRow.ctrl, "button", {
    cls: "pf-set-btn pf-is-hidden",
    text: isZh ? "安装组件" : "Install",
    attr: { type: "button", "data-pf-testid": "v21-trans-install-btn" },
  }) as HTMLButtonElement;
  trInstallBtn.hidden = true;
  const setTrInstallVisible = (show: boolean) => {
    trInstallBtn.classList.toggle("pf-is-hidden", !show);
    trInstallBtn.hidden = !show;
  };
  const checkTrStatus = () => {
    setInlineStatus(trStatusSlot, "idle", isZh ? "检测中…" : "Checking…");
    void safeRpcJson<CompanionStatusSnapshot>(
      host.getClient(),
      "native.trans.status"
    ).then((st) => {
      if (!trStatusSlot.isConnected) return;
      if (st?.available) {
        setInlineStatus(trStatusSlot, "idle", isZh ? "已就绪" : "Available");
        setTrInstallVisible(false);
      } else {
        setInlineStatus(
          trStatusSlot,
          "idle",
          isZh ? "未安装" : "Not installed"
        );
        setTrInstallVisible(true);
      }
    });
  };
  trInstallBtn.addEventListener("click", () => {
    const installer =
      host.installCompanionBinary ??
      ((id: "embed" | "ocr" | "fetch" | "trans") =>
        ensureCompanionBinaryById(id, { forceCheck: true }));
    trInstallBtn.disabled = true;
    setInlineStatus(trStatusSlot, "idle", isZh ? "安装中…" : "Installing…");
    void installer("trans")
      .then((installedPath) => {
        if (!trStatusSlot.isConnected) return;
        if (installedPath) {
          invalidateV21ClientCaches(host.getClient(), "kernel");
          setTrInstallVisible(false);
          setInlineStatus(trStatusSlot, "ok", isZh ? "已就绪" : "Available");
          checkTrStatus();
        } else {
          setInlineStatus(
            trStatusSlot,
            "err",
            isZh
              ? "安装未完成，请重试或检查代理"
              : "Install failed — retry or check proxy"
          );
        }
      })
      .catch((err) => {
        if (!trStatusSlot.isConnected) return;
        const msg = err instanceof Error ? err.message : String(err ?? "");
        setInlineStatus(
          trStatusSlot,
          "err",
          msg
            ? isZh
              ? `安装失败：${msg.slice(0, 80)}`
              : `Install failed: ${msg.slice(0, 80)}`
            : isZh
              ? "安装失败"
              : "Install failed"
        );
      })
      .finally(() => {
        trInstallBtn.disabled = false;
      });
  });
  checkTrStatus();

  // trans_default_view (canonical backend enum: original | overlay | side_by_side)
  const viewRaw = readStringSetting(s, "trans_default_view", "original");
  let activeView: TransDefaultViewId =
    viewRaw === "side_by_side"
      ? "side_by_side"
      : viewRaw === "translated" ||
          viewRaw === "overlay" ||
          viewRaw === "bilingual"
        ? "translated"
        : "original";
  const viewRow = createRow(trSec, {
    label: isZh ? "默认翻译视图" : "Default translation view",
    desc: isZh ? "打开论文时的初始模式" : "Initial mode when opening a paper",
    field: "trans_default_view",
  });
  const viewStatus = el(viewRow.ctrl, "span", { cls: "pf-set-inline-status" });
  const viewSeg = createSegmentedControl<TransDefaultViewId>(
    viewRow.ctrl,
    [
      { value: "original", label: isZh ? "原文" : "Original" },
      { value: "translated", label: isZh ? "译文" : "Translated" },
      { value: "side_by_side", label: isZh ? "并排" : "Side-by-Side" },
    ],
    activeView,
    (next) => {
      const prevView = activeView;
      const backendVal = next === "translated" ? "overlay" : next;
      viewSeg.setActive(next);
      void persistConfigField(
        host,
        "trans_default_view",
        backendVal,
        viewStatus,
        () => viewSeg.setActive(prevView)
      ).then((ok) => {
        if (ok) activeView = next;
      });
    },
    isZh ? "默认翻译视图" : "Default translation view",
    "v21-trans-default-view"
  );
  viewRow.row.title = isZh
    ? "阅读时按住 Alt 可临时查看原文"
    : "Hold Alt while reading to peek at the original text";

  // trans_target_lang
  const langRow = createRow(trSec, {
    label: isZh ? "目标翻译语言" : "Target language",
    desc: isZh
      ? "常用语言，或输入语言缩写（如 de、fr）"
      : "Preset or short language code (e.g. de, fr)",
    field: "trans_target_lang",
  });
  const curLang = readStringSetting(s, "trans_target_lang", "zh");
  const langSelect = el(langRow.ctrl, "select", {
    cls: "pf-set-select pf-input-compact",
    attr: {
      "aria-label": isZh ? "目标翻译语言" : "Target language",
      "data-pf-testid": "v21-trans-target-lang-select",
    },
  }) as HTMLSelectElement;
  for (const [val, text] of [
    ["zh", isZh ? "中文 (zh)" : "Chinese (zh)"],
    ["en", "English (en)"],
    ["ja", "日本語 (ja)"],
    ["custom", isZh ? "自定义…" : "Custom…"],
  ]) {
    const opt = el(langSelect, "option", { text });
    opt.value = val;
  }
  const isPreset = curLang === "zh" || curLang === "en" || curLang === "ja";
  langSelect.value = isPreset ? curLang : "custom";
  const customLang = el(langRow.ctrl, "input", {
    cls: "pf-set-input is-mono pf-input-compact",
    attr: {
      type: "text",
      placeholder: "e.g. de / fr",
      "data-pf-testid": "v21-trans-target-lang-custom",
    },
  }) as HTMLInputElement;
  customLang.value = isPreset ? "" : curLang;
  customLang.hidden = isPreset;
  const langStatus = el(langRow.ctrl, "span", { cls: "pf-set-inline-status" });
  langSelect.addEventListener("change", () => {
    if (langSelect.value === "custom") {
      customLang.hidden = false;
      customLang.focus();
      return;
    }
    customLang.hidden = true;
    const prev = readStringSetting(s, "trans_target_lang", "zh");
    void persistConfigField(
      host,
      "trans_target_lang",
      langSelect.value,
      langStatus,
      () => {
        langSelect.value = prev;
      }
    );
  });
  customLang.addEventListener("change", () => {
    const v = customLang.value.trim();
    if (!v) return;
    const prev = readStringSetting(s, "trans_target_lang", "zh");
    void persistConfigField(host, "trans_target_lang", v, langStatus, () => {
      customLang.value =
        prev === "zh" || prev === "en" || prev === "ja" ? "" : prev;
    });
  });

  // Unified translation provider selector + key + model fetch + base URL
  const curTransProvId = readStringSetting(s, "trans_provider", "deepseek");
  const curTransPreset =
    TRANS_PROVIDER_PRESETS.find((p) => p.id === curTransProvId) ??
    TRANS_PROVIDER_PRESETS[0];
  const tpRow = createRow(trSec, {
    label: isZh ? "翻译服务商" : "Provider",
    field: "trans_provider",
  });
  const tpStatus = el(tpRow.ctrl, "span", { cls: "pf-set-inline-status" });
  const tpSelect = el(tpRow.ctrl, "select", {
    cls: "pf-set-select pf-input-compact",
    attr: {
      "aria-label": isZh ? "翻译服务商" : "Translation provider",
      "data-pf-testid": "v21-trans-provider-select",
    },
  }) as HTMLSelectElement;
  for (const p of TRANS_PROVIDER_PRESETS) {
    const opt = el(tpSelect, "option", {
      text: isZh ? p.labelZh : p.labelEn,
      attr: { "data-pf-testid": `v21-trans-provider-${p.id}` },
    });
    opt.value = p.id;
  }
  tpSelect.value = curTransPreset.id;
  tpSelect.addEventListener("change", () => {
    const next = tpSelect.value;
    const prevProv = curTransPreset.id;
    const draftKeyInput = trSec.querySelector<HTMLInputElement>(
      '[data-pf-testid="v21-trans-key-input"]'
    );
    const hasUnsavedDraft = Boolean(draftKeyInput?.value.trim());
    const preset =
      TRANS_PROVIDER_PRESETS.find((p) => p.id === next) ??
      TRANS_PROVIDER_PRESETS[0];
    void (async () => {
      const ok1 = await persistConfigField(
        host,
        "trans_provider",
        next,
        tpStatus,
        () => {
          tpSelect.value = prevProv;
        }
      );
      if (!ok1) return;
      if (preset.baseUrl) {
        const ok2 = await persistConfigField(
          host,
          "trans_base_url",
          preset.baseUrl,
          tpStatus
        );
        if (!ok2) return;
        const ok3 = await persistConfigField(
          host,
          "trans_model",
          preset.model,
          tpStatus
        );
        if (!ok3) return;
      }
      if (hasUnsavedDraft) {
        setInlineStatus(
          tpStatus,
          "warn",
          isZh
            ? "已切换服务商，请先保存或重新输入未保存的密钥"
            : "Provider switched — re-enter unsaved key draft if needed"
        );
        return;
      }
      host.refresh();
    })();
  });

  renderUnifiedProviderCard(trSec, host, {
    service: "trans",
    kind: "trans",
    preset: curTransPreset,
    baseField: "trans_base_url",
    modelField: "trans_model",
    configuredFlag: "_trans_configured",
    testIdPrefix: "v21-trans",
    keyLabel: isZh ? "API 密钥" : "API Key",
    modelLabel: isZh ? "翻译模型" : "Translation model",
  });

  // 4-option Chinese typography preset (zero-API instant re-typeset)
  const curFontPreset = readStringSetting(
    s,
    "trans_font_preset",
    "medium_serif"
  );
  const fpRow = createRow(trSec, {
    label: isZh ? "排版字体预设" : "Typography preset",
    field: "trans_font_preset",
  });
  const fpStatus = el(fpRow.ctrl, "span", { cls: "pf-set-inline-status" });
  const fpSeg = createSegmentedControl<string>(
    fpRow.ctrl,
    FONT_PRESETS.map((f) => ({
      value: f.id,
      label: isZh ? f.labelZh : f.labelEn,
      testId: `v21-trans-font-${f.id}`,
    })),
    curFontPreset,
    (next) => {
      fpSeg.setActive(next);
      void persistConfigField(host, "trans_font_preset", next, fpStatus, () =>
        fpSeg.setActive(curFontPreset)
      );
    },
    isZh ? "排版字体预设" : "Typography preset",
    "v21-trans-font-preset-seg"
  );

  // ── Section 3: Existing Appearance Controls (collapsed cleanly, no double heading) ──
  const appSec = createSection(panel, isZh ? "界面与外观" : "Appearance");
  const appDisc = el(appSec, "details", {
    cls: "pf-set-disclosure",
    attr: { "data-pf-testid": "v21-appearance-disclosure" },
  });
  el(appDisc, "summary", {
    text: isZh ? "主题、密度与视觉风格" : "Theme, density & appearance",
  });
  const appBody = el(appDisc, "div", { cls: "pf-set-disclosure-body" });
  host.renderAppearanceBody(appBody);
}

const FETCH_DIAG_TIMEOUT_MS = 8000;

/** Tab 5: 抓取 (`fetch`) — Single unified card-wrapped flow (zero duplicate top/bottom controls). */
export function renderV21FetchTab(
  containerEl: HTMLElement,
  host: V21SettingsHost
): void {
  const isZh = host.isZh;
  const s = host.settings;
  const cli = host.getClient();
  const panel = el(containerEl, "div", {
    cls: "pf-set-panel",
    attr: {
      role: "tabpanel",
      id: "pf-v21-panel-fetch",
      "aria-labelledby": "pf-v21-tab-fetch",
      "data-pf-testid": "v21-panel-fetch",
    },
  });

  // Quiet 1-line intro (no duplicate Download Help card or duplicate topbar buttons)
  const introEl = el(panel, "p", {
    cls: "pf-set-row-desc pf-fetch-quiet-intro",
    attr: { "data-pf-testid": "fetch-quiet-intro" },
  });
  if (host.mountFetchIntro) {
    host.mountFetchIntro(introEl);
  } else {
    introEl.textContent = isZh
      ? "文献抓取：开放获取自动下载；订阅文献需校园网或 WebVPN；无权限或遇网站验证时可稍后重试或手动拖入 PDF。"
      : "Paper fetching: OA papers download automatically; subscribed papers need campus network or WebVPN; retry or drop a PDF when restricted.";
  }

  // ── Section 1: Flat selection cards directly on settings canvas + collapsible manual school picker ──
  const modeWrap = el(panel, "section", {
    cls: "pf-set-section pf-fetch-flat-section",
    attr: { "data-pf-testid": "v21-fetch-section" },
  });
  el(modeWrap, "h3", {
    cls: "pf-set-section-head",
    text: isZh ? "选择下载方式" : "Download Mode",
  });
  let manualHost: HTMLElement = modeWrap;
  if (host.mountFetchIdentityAndDetect) {
    const identWrap = el(modeWrap, "div", { cls: "pf-fetch-flat-modes" });
    host.mountFetchIdentityAndDetect(identWrap, {
      applyConfigState: (patch) => {
        if (typeof patch.school_id === "string") {
          lastSchoolId = patch.school_id;
          const resolvedId =
            schoolAliasToCanonical.get(patch.school_id) ?? patch.school_id;
          if (
            resolvedId &&
            schoolSelect.querySelector(`option[value="${resolvedId}"]`)
          ) {
            schoolSelect.value = resolvedId;
          } else if (!resolvedId) {
            schoolSelect.value = "";
          }
        }
        if (typeof patch.webvpn_base === "string") {
          customWebvpnInput.value = patch.webvpn_base;
        }
        if (
          patch.institution_mode === "auto" ||
          patch.institution_mode === "direct" ||
          patch.institution_mode === "webvpn"
        ) {
          instSeg.setActive(patch.institution_mode);
        }
        syncCustomWebvpnVisibility();
      },
      refreshDiagnostics: (force = true) => {
        if (netPill.isConnected) runDiag(force);
      },
    });
    const manualDisc = el(modeWrap, "details", {
      cls: "pf-set-disclosure pf-fetch-manual-disclosure",
      attr: { "data-pf-testid": "v21-fetch-manual-disclosure" },
    });
    el(manualDisc, "summary", {
      text: isZh
        ? "手动选择高校或自定义地址"
        : "Choose school or custom URL manually",
    });
    manualHost = el(manualDisc, "div", { cls: "pf-set-disclosure-body" });
  }

  // ── Card 2: Network status, Chrome login, Re-check & Live 3-layer verification ──
  const statusSec = createSection(
    panel,
    isZh ? "网络状态与实测验证" : "Network Status & Verification",
    "v21-fetch-status-section"
  );
  const netRow = createRow(statusSec, {
    label: isZh ? "网络与会话" : "Network & session",
    testId: "v21-fetch-status-row",
  });
  netRow.row.classList.add("pf-fetch-status-row");
  const statusActions = el(netRow.ctrl, "div", {
    cls: "pf-fetch-status-actions",
  });
  const netPill = el(statusActions, "span", {
    cls: "pf-set-inline-status pf-set-fetch-status",
    attr: {
      "data-pf-testid": "v21-fetch-companion-status",
      title: isZh ? "点击检测查看完整诊断" : "Click Check for full diagnostics",
    },
  });
  const fetchInstallBtn = el(statusActions, "button", {
    cls: "pf-set-btn pf-is-hidden",
    text: isZh ? "安装组件" : "Install",
    attr: { type: "button", "data-pf-testid": "v21-fetch-install-btn" },
  }) as HTMLButtonElement;
  fetchInstallBtn.hidden = true;
  const setFetchInstallVisible = (show: boolean) => {
    fetchInstallBtn.classList.toggle("pf-is-hidden", !show);
    fetchInstallBtn.hidden = !show;
  };
  const loginBtn = el(statusActions, "button", {
    cls: "pf-set-btn",
    text: isZh ? "Chrome 登录" : "Chrome Login",
    attr: {
      type: "button",
      "data-pf-testid": "v21-fetch-chrome-login-btn",
      title: isZh
        ? "打开 Chrome 登录校园网/WebVPN，仅保存登录状态，绝不保存密码"
        : "Opens Chrome for campus/WebVPN SSO; saves sign-in session only, never passwords",
    },
  }) as HTMLButtonElement;
  const probeBtn = el(statusActions, "button", {
    cls: "pf-set-btn is-ghost",
    text: isZh ? "重新检测" : "Re-check",
    attr: { type: "button", "data-pf-testid": "v21-fetch-diagnostics-btn" },
  }) as HTMLButtonElement;
  const proofHost = el(statusSec, "div", {
    cls: "pf-fetch-proof-host",
    attr: { "data-pf-testid": "webvpn-proof-host" },
  });
  if (host.mountFetchVerifyButton) {
    host.mountFetchVerifyButton(statusActions, proofHost);
  }
  const loginStatus = el(statusSec, "div", {
    cls: "pf-set-inline-status pf-fetch-login-status",
    attr: { "data-pf-testid": "v21-fetch-login-status" },
  });

  // ── Card 3: Default Zotero inbox & collapsed proxy/publisher keys ──
  const advSec = createSection(
    panel,
    isZh ? "收件夹与高级密钥" : "Inbox & Advanced Keys",
    "v21-fetch-inbox-section"
  );

  const paintDiag = (
    d: NativeFetchDiagnosticsDto | null,
    fallback?: CompanionStatusSnapshot | null
  ) => {
    if (!netPill.isConnected) return;
    if (d) {
      setFetchInstallVisible(!d.available);
      const modeMap: Record<string, [string, string, "ok" | "warn" | "idle"]> =
        {
          direct: ["直连 / 开放获取", "Direct / OA", "ok"],
          campus_direct: ["校园网直连", "Campus direct", "ok"],
          webvpn: ["WebVPN 有效", "WebVPN active", "ok"],
          webvpn_expired: ["WebVPN 已过期", "WebVPN expired", "warn"],
          proxy: ["代理", "Proxy", "ok"],
          oa_only: ["仅开放获取", "OA only", "idle"],
        };
      const dRec = d as unknown as Record<string, unknown>;
      const dDet =
        dRec.details && typeof dRec.details === "object"
          ? (dRec.details as Record<string, unknown>)
          : {};
      const webvpnState = String(
        dRec.webvpn_state ?? dDet.webvpn_state ?? ""
      ).toLowerCase();
      const institutionEnabled =
        dRec.institution_enabled === true || dDet.institution_enabled === true;
      const hasExplicitExpired =
        typeof dRec.webvpn_expired === "boolean" ||
        typeof dDet.webvpn_expired === "boolean";
      const explicitExpired =
        dRec.webvpn_expired === true || dDet.webvpn_expired === true;
      const webvpnConfigured = Boolean(
        d.school_id || institutionEnabled || d.webvpn_base
      );
      const webvpnMissing =
        !explicitExpired &&
        d.webvpn_valid !== true &&
        webvpnState === "missing" &&
        webvpnConfigured &&
        !d.proxy_url;
      const webvpnUnconfigured =
        !explicitExpired &&
        (webvpnState === "unconfigured" || !webvpnConfigured);
      const webvpnExpired = hasExplicitExpired
        ? explicitExpired
        : !webvpnUnconfigured &&
          !webvpnMissing &&
          (d.webvpn_valid === false || d.network_mode === "webvpn_expired");
      const safeMode =
        webvpnUnconfigured && d.network_mode === "webvpn_expired"
          ? "oa_only"
          : d.network_mode;
      const [lz, le, tone]: [string, string, "ok" | "warn" | "idle"] =
        !d.available
          ? ["未安装", "Not installed", "idle"]
          : webvpnExpired
            ? ["WebVPN 已过期", "WebVPN expired", "warn"]
            : webvpnMissing
              ? ["未登录 WebVPN", "WebVPN not logged in", "idle"]
              : (modeMap[safeMode] ?? ["仅开放获取", "OA only", "idle"]);
      setInlineStatus(netPill, tone, isZh ? lz : le);
      netPill.title = [
        webvpnExpired
          ? isZh
            ? "WebVPN 会话已过期，请点击登录刷新"
            : "WebVPN session expired — re-login required"
          : webvpnMissing
            ? isZh
              ? "校外访问时可点击登录 WebVPN"
              : "Log in to WebVPN below if off-campus"
            : "",
        d.chrome_path
          ? `Chrome: ${d.chrome_path}`
          : d.chrome_ready
            ? "Chrome: ready"
            : "Chrome: login needed",
        d.proxy_url ? `Proxy: ${d.proxy_url}` : "",
        typeof d.session_count === "number"
          ? `Sessions: ${d.session_count}`
          : "",
        d.webvpn_base ? `WebVPN: ${d.webvpn_base}` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      if (d.configured_keys) {
        for (const k of PUBLISHER_KEY_FIELDS) {
          const badge = advBody.querySelector<HTMLElement>(
            `[data-pf-testid="v21-fetch-key-${k.flag}-status"]`
          );
          if (badge)
            setInlineStatus(
              badge,
              d.configured_keys[k.flag] ? "ok" : "idle",
              d.configured_keys[k.flag] ? (isZh ? "已配置" : "Set") : ""
            );
        }
      }
      if (d.proxy_url && !proxyInput.value) proxyInput.value = d.proxy_url;
      if (d.unpaywall_email && !emailInput.value)
        emailInput.value = d.unpaywall_email;
      if (d.school_id) {
        lastSchoolId = d.school_id;
        const resolvedId =
          schoolAliasToCanonical.get(d.school_id) ?? d.school_id;
        if (schoolSelect.querySelector(`option[value="${resolvedId}"]`)) {
          schoolSelect.value = resolvedId;
        }
      } else {
        lastSchoolId = "";
        schoolSelect.value = "";
        if (d.webvpn_base && !customWebvpnInput.value) {
          customWebvpnInput.value = d.webvpn_base;
        }
      }
      syncCustomWebvpnVisibility();
      if (
        d.institution_mode === "auto" ||
        d.institution_mode === "direct" ||
        d.institution_mode === "webvpn"
      ) {
        instSeg.setActive(d.institution_mode);
      }
      return;
    }
    if (fallback) {
      setFetchInstallVisible(!fallback.available);
      if (!fallback.available) {
        setInlineStatus(netPill, "idle", isZh ? "未安装" : "Not installed");
      } else if (fallback.chrome_session_ready) {
        setInlineStatus(
          netPill,
          "ok",
          isZh ? "Chrome 会话就绪" : "Chrome ready"
        );
      } else {
        setInlineStatus(
          netPill,
          "warn",
          isZh ? "待登录 Chrome" : "Chrome login"
        );
      }
      return;
    }
    setFetchInstallVisible(false);
    setInlineStatus(
      netPill,
      "idle",
      isZh ? "暂未获取状态 · 点击重试" : "Status unavailable · Retry",
      true
    );
  };

  const settingsOriginId = `settings-fetch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let lastObservedDiagSig: string | null = null;
  let lastObservedWebvpnValid: boolean | undefined;
  let diagReqId = 0;
  let diagTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  const clearDiagTimer = () => {
    if (diagTimeoutTimer !== null) {
      clearTimeout(diagTimeoutTimer);
      diagTimeoutTimer = null;
    }
  };
  const computeDiagSig = (d: NativeFetchDiagnosticsDto): string =>
    [
      d.available ? "1" : "0",
      d.network_mode ?? "",
      d.school_id ?? "",
      d.institution_mode ?? "",
      d.webvpn_base ?? "",
      String(d.webvpn_valid ?? ""),
      String(d.chrome_ready ?? ""),
      d.proxy_url ?? "",
      JSON.stringify(d.configured_keys ?? {}),
    ].join("|");
  const dispatchFetchStatusChanged = () => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("paperforge:fetch-status-changed", {
          detail: { origin: settingsOriginId },
        })
      );
    }
  };

  const runDiag = (force = false, broadcast = force) => {
    clearDiagTimer();
    const myReqId = ++diagReqId;
    if (!cli) {
      setFetchInstallVisible(false);
      setInlineStatus(
        netPill,
        "warn",
        isZh ? "本地引擎未连接" : "Engine offline"
      );
      if (broadcast) dispatchFetchStatusChanged();
      return;
    }
    const cachedDiag = fetchTabCacheByClient.get(cli)?.diag;
    if (force || !cachedDiag) {
      setInlineStatus(netPill, "idle", isZh ? "检测中…" : "Checking…");
    }
    let settled = false;
    diagTimeoutTimer = setTimeout(() => {
      if (settled || myReqId !== diagReqId || !netPill.isConnected) return;
      settled = true;
      diagTimeoutTimer = null;
      setFetchInstallVisible(false);
      setInlineStatus(
        netPill,
        "warn",
        isZh ? "检测超时 · 点击重试" : "Check timed out · Retry"
      );
    }, FETCH_DIAG_TIMEOUT_MS);

    if (typeof cli.nativeFetchDiagnostics === "function") {
      void fetchDiagCached(cli, force)
        .then((d) => {
          if (settled || myReqId !== diagReqId) return;
          if (d) {
            settled = true;
            clearDiagTimer();
            lastObservedDiagSig = computeDiagSig(d);
            lastObservedWebvpnValid = d.webvpn_valid;
            paintDiag(d);
            if (broadcast) dispatchFetchStatusChanged();
          } else {
            void safeRpcJson<CompanionStatusSnapshot>(
              cli,
              "native.fetch.status"
            ).then((st) => {
              if (settled || myReqId !== diagReqId) return;
              settled = true;
              clearDiagTimer();
              paintDiag(null, st);
              if (broadcast) dispatchFetchStatusChanged();
            });
          }
        })
        .catch(() => {
          if (settled || myReqId !== diagReqId) return;
          settled = true;
          clearDiagTimer();
          paintDiag(null, null);
        });
    } else {
      void safeRpcJson<CompanionStatusSnapshot>(
        cli,
        "native.fetch.status"
      ).then((st) => {
        if (settled || myReqId !== diagReqId) return;
        settled = true;
        clearDiagTimer();
        paintDiag(null, st);
        if (broadcast) dispatchFetchStatusChanged();
      });
    }
  };
  probeBtn.addEventListener("click", () => runDiag(true));

  // Manual row: School + institution mode (inside collapsible disclosure when unified host is mounted)
  const schoolRow = createRow(manualHost, {
    label: isZh ? "高校机构" : "Institution",
    testId: "v21-fetch-school-row",
  });
  const schoolSelect = el(schoolRow.ctrl, "select", {
    cls: "pf-set-select pf-set-fetch-school",
    attr: {
      "aria-label": isZh ? "高校机构" : "Institution",
      "data-pf-testid": "v21-fetch-school-select",
    },
  }) as HTMLSelectElement;
  let schoolsCache: NativeFetchSchoolDto[] = [];
  let schoolAliasToCanonical = new Map<string, string>();
  let lastSchoolId = "";
  const schoolKindPriority = (kind?: string): number => {
    const k = String(kind ?? "")
      .trim()
      .toLowerCase();
    if (k === "wrd" || k === "wrdvpn" || k === "webvpn") return 3;
    if (k === "ezproxy" || k === "shibboleth") return 2;
    if (k === "carsi") return 1;
    return 0;
  };
  const fillSchools = (items: NativeFetchSchoolDto[]) => {
    const stripProto = (n: string) =>
      n
        .replace(
          /\s*\([^)]*(?:webvpn|carsi|shibboleth|ezproxy|vpn)[^)]*\)\s*$/i,
          ""
        )
        .trim();
    const byKey = new Map<
      string,
      { canonical: NativeFetchSchoolDto; ids: string[] }
    >();
    const order: string[] = [];
    for (const sc of items) {
      const key = (
        sc.chinese_name?.trim() || stripProto(sc.name)
      ).toLowerCase();
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, { canonical: sc, ids: [sc.id] });
        order.push(key);
      } else {
        existing.ids.push(sc.id);
        if (
          schoolKindPriority(sc.kind) >
          schoolKindPriority(existing.canonical.kind)
        ) {
          existing.canonical = sc;
        }
      }
    }
    const deduped: NativeFetchSchoolDto[] = [];
    const aliasMap = new Map<string, string>();
    const mergedIds = new Set<string>();
    for (const key of order) {
      const grp = byKey.get(key)!;
      deduped.push(grp.canonical);
      if (grp.ids.length > 1) mergedIds.add(grp.canonical.id);
      for (const id of grp.ids) {
        aliasMap.set(id, grp.canonical.id);
      }
    }
    schoolsCache = deduped;
    schoolAliasToCanonical = aliasMap;
    schoolSelect.textContent = "";
    const customOpt = el(schoolSelect, "option", {
      text: isZh ? "自定义" : "Custom",
    });
    customOpt.value = "";
    for (const sc of deduped) {
      const enName = mergedIds.has(sc.id) ? stripProto(sc.name) : sc.name;
      const label = (isZh ? sc.chinese_name || enName : enName).trim();
      const opt = el(schoolSelect, "option", {
        text: label,
      });
      opt.value = sc.id;
    }
    const resolvedLast =
      (lastSchoolId && schoolAliasToCanonical.get(lastSchoolId)) ||
      lastSchoolId;
    if (
      resolvedLast &&
      schoolSelect.querySelector(`option[value="${resolvedLast}"]`)
    ) {
      schoolSelect.value = resolvedLast;
    }
    syncCustomWebvpnVisibility();
  };
  let customWebvpnRowEl: HTMLElement | null = null;
  const syncCustomWebvpnVisibility = () => {
    if (!customWebvpnRowEl) return;
    const isCustom = !schoolSelect.value && !lastSchoolId;
    customWebvpnRowEl.classList.toggle("pf-is-hidden", !isCustom);
    customWebvpnRowEl.hidden = !isCustom;
  };
  fillSchools([]);
  const instSeg = createSegmentedControl<"auto" | "direct" | "webvpn">(
    schoolRow.ctrl,
    [
      { value: "auto", label: isZh ? "自动" : "Auto" },
      { value: "direct", label: isZh ? "校园网" : "Direct" },
      { value: "webvpn", label: "WebVPN" },
    ],
    "auto",
    (mode) => {
      instSeg.setActive(mode);
      if (cli) {
        const cached = fetchTabCacheByClient.get(cli);
        if (cached?.diag) {
          cached.diag = { ...cached.diag, institution_mode: mode };
        }
        invalidateV21ClientCaches(cli, "fetch");
      }
      const cfgP = cli?.nativeFetchConfigure?.({ institution_mode: mode });
      if (cfgP) {
        void cfgP.then(() => {
          if (netPill.isConnected) runDiag(true);
        });
      } else {
        dispatchFetchStatusChanged();
      }
    },
    isZh ? "机构访问模式" : "Institution mode",
    "v21-fetch-inst-mode-seg"
  );
  schoolSelect.addEventListener("change", () => {
    const picked = schoolsCache.find((sc) => sc.id === schoolSelect.value);
    lastSchoolId = picked?.id ?? "";
    syncCustomWebvpnVisibility();
    if (cli) {
      const cached = fetchTabCacheByClient.get(cli);
      if (cached?.diag) {
        cached.diag = {
          ...cached.diag,
          school_id: picked?.id ?? "",
          school_name: picked ? picked.chinese_name || picked.name : "",
        };
      }
      invalidateV21ClientCaches(cli, "fetch");
    }
    const cfgPromise = cli?.nativeFetchConfigure?.(
      picked
        ? {
            school_id: picked.id,
            school_name: picked.chinese_name || picked.name,
          }
        : { school_id: "", school_name: "" }
    );
    if (cfgPromise) {
      void cfgPromise.then(() => {
        if (netPill.isConnected) runDiag(true);
      });
    }
  });
  let focusRefreshHandler: (() => void) | null = null;
  let loginPollTimer: ReturnType<typeof setInterval> | null = null;
  const stopLoginWatch = () => {
    clearDiagTimer();
    if (loginPollTimer) {
      clearInterval(loginPollTimer);
      loginPollTimer = null;
    }
    if (focusRefreshHandler && typeof window !== "undefined") {
      window.removeEventListener("focus", focusRefreshHandler);
      focusRefreshHandler = null;
    }
  };
  host.registerCleanup?.(stopLoginWatch);
  const checkAfterLogin = () => {
    if (!netPill.isConnected) {
      stopLoginWatch();
      return;
    }
    if (!cli || typeof cli.nativeFetchDiagnostics !== "function") return;
    void fetchDiagCached(cli, true).then((d) => {
      if (!netPill.isConnected) {
        stopLoginWatch();
        return;
      }
      if (d) {
        const nextSig = computeDiagSig(d);
        const transitioned =
          d.webvpn_valid !== lastObservedWebvpnValid ||
          (lastObservedDiagSig !== null && nextSig !== lastObservedDiagSig);
        lastObservedDiagSig = nextSig;
        lastObservedWebvpnValid = d.webvpn_valid;
        paintDiag(d);
        if (d.webvpn_valid === true) {
          stopLoginWatch();
          setInlineStatus(
            loginStatus,
            "ok",
            isZh ? "WebVPN 登录成功" : "WebVPN signed in"
          );
          dispatchFetchStatusChanged();
        } else if (transitioned) {
          dispatchFetchStatusChanged();
        }
      }
    });
  };
  loginBtn.addEventListener("click", () => {
    loginBtn.disabled = true;
    const p = cli?.nativeFetchLogin?.("webvpn");
    if (!p) {
      loginBtn.disabled = false;
      return;
    }
    void p
      .then((res) => {
        if (!netPill.isConnected) return;
        const launched =
          (res as { launched?: boolean } | null | undefined)?.launched === true;
        if (!launched) {
          const errDetail = String(
            (res as { error?: string } | null | undefined)?.error ?? ""
          ).trim();
          setInlineStatus(
            loginStatus,
            "warn",
            errDetail && (!isZh || /[\u4e00-\u9fff]/.test(errDetail))
              ? errDetail
              : isZh
                ? "未能启动 Chrome，请检查浏览器或高校 WebVPN 配置"
                : errDetail || "Failed to launch Chrome — check browser setup"
          );
          return;
        }
        setInlineStatus(
          loginStatus,
          "idle",
          isZh
            ? "已打开 Chrome，登录完成后将自动刷新状态…"
            : "Chrome opened — status refreshes automatically after sign-in…"
        );
        stopLoginWatch();
        const deadline = Date.now() + 180_000;
        const onPollTick = () => {
          if (!netPill.isConnected) {
            stopLoginWatch();
            return;
          }
          if (Date.now() > deadline) {
            stopLoginWatch();
            setInlineStatus(
              loginStatus,
              "warn",
              isZh
                ? "等待超时，请确认浏览器已完成登录后点击「重新检测」"
                : "Timed out — click Re-check after signing in"
            );
            return;
          }
          checkAfterLogin();
        };
        loginPollTimer = setInterval(onPollTick, 3000);
        if (typeof window !== "undefined") {
          focusRefreshHandler = onPollTick;
          window.addEventListener("focus", onPollTick);
        }
      })
      .finally(() => {
        loginBtn.disabled = false;
      });
  });

  // Row 2b: Custom WebVPN URL (visible only when "自定义" is active)
  const customWebvpnRow = createRow(manualHost, {
    label: isZh ? "自定义 WebVPN 地址" : "Custom WebVPN URL",
    testId: "v21-fetch-custom-webvpn-row",
  });
  customWebvpnRowEl = customWebvpnRow.row;
  const customWebvpnInput = el(customWebvpnRow.ctrl, "input", {
    cls: "pf-set-input is-mono",
    attr: {
      type: "url",
      placeholder: "https://webvpn.example.edu.cn",
      "data-pf-testid": "v21-fetch-custom-webvpn-input",
    },
  }) as HTMLInputElement;
  const customWebvpnStatus = el(customWebvpnRow.ctrl, "span", {
    cls: "pf-set-inline-status",
    attr: { "data-pf-testid": "v21-fetch-custom-webvpn-status" },
  });
  const customWebvpnSaveBtn = el(customWebvpnRow.ctrl, "button", {
    cls: "pf-set-btn",
    text: isZh ? "保存" : "Save",
    attr: { type: "button", "data-pf-testid": "v21-fetch-custom-webvpn-save" },
  }) as HTMLButtonElement;
  customWebvpnSaveBtn.addEventListener("click", () => {
    const rawUrl = customWebvpnInput.value.trim();
    if (!rawUrl) {
      customWebvpnSaveBtn.disabled = true;
      if (cli) invalidateV21ClientCaches(cli, "fetch");
      void cli
        ?.nativeFetchConfigure?.({
          school_id: "",
          school_name: "",
          webvpn_base: "",
          institution_enabled: false,
        })
        .then((res) => {
          if (!customWebvpnStatus.isConnected) return;
          setInlineStatus(
            customWebvpnStatus,
            res ? "ok" : "err",
            res ? (isZh ? "已清除" : "Cleared") : isZh ? "保存失败" : "Failed"
          );
          if (res && netPill.isConnected) runDiag(true);
        })
        .finally(() => {
          customWebvpnSaveBtn.disabled = false;
        });
      return;
    }
    let validHttps = false;
    try {
      const parsed = new URL(rawUrl);
      validHttps = parsed.protocol === "https:" && Boolean(parsed.hostname);
    } catch {
      validHttps = false;
    }
    if (!validHttps) {
      setInlineStatus(
        customWebvpnStatus,
        "warn",
        isZh ? "请输入有效的 https:// 地址" : "Enter a valid https:// URL"
      );
      return;
    }
    customWebvpnSaveBtn.disabled = true;
    if (cli) invalidateV21ClientCaches(cli, "fetch");
    void cli
      ?.nativeFetchConfigure?.({
        school_id: "",
        school_name: "",
        webvpn_base: rawUrl,
        institution_enabled: true,
      })
      .then((res) => {
        if (!customWebvpnStatus.isConnected) return;
        setInlineStatus(
          customWebvpnStatus,
          res ? "ok" : "err",
          res ? (isZh ? "已保存" : "Saved") : isZh ? "保存失败" : "Failed"
        );
        if (res && netPill.isConnected) runDiag(true);
      })
      .finally(() => {
        customWebvpnSaveBtn.disabled = false;
      });
  });
  syncCustomWebvpnVisibility();

  // Row 3: Default Zotero inbox collection
  const colRow = createRow(advSec, {
    label: isZh ? "Zotero 默认收件夹" : "Zotero default inbox",
    desc: isZh
      ? "抓到的新文献默认放入 Zotero「pf-inbox」，在文献中心再自由归入项目。"
      : 'New papers are saved to Zotero "pf-inbox" by default; organize them into projects freely in Literature Hub.',
    field: "fetch_default_collection",
  });
  const colSelect = el(colRow.ctrl, "select", {
    cls: "pf-set-select",
    attr: {
      "aria-label": isZh ? "Zotero 默认收件夹" : "Zotero default inbox",
      "data-pf-testid": "v21-fetch-default-collection-select",
    },
  }) as HTMLSelectElement;
  const colStatus = el(colRow.ctrl, "span", { cls: "pf-set-inline-status" });
  const curCol = readStringSetting(s, "fetch_default_collection", "");
  const fillCollections = (items: V21ZoteroCollectionItem[]) => {
    colSelect.textContent = "";
    const inboxSt = host.getInboxState?.();
    const managedName =
      inboxSt && !inboxSt.user_override && inboxSt.zotero_name
        ? inboxSt.zotero_name
        : "pf-inbox";
    const escalatedSuffix =
      inboxSt && !inboxSt.user_override && inboxSt.collision_from
        ? isZh
          ? `（已避让同名 ${inboxSt.collision_from}）`
          : ` (auto-escalated from ${inboxSt.collision_from})`
        : isZh
          ? "（默认托管）"
          : " (managed default)";
    const autoOpt = el(colSelect, "option", {
      text: `${managedName}${escalatedSuffix}`,
    });
    autoOpt.value = "";
    let seenCur = curCol === "";
    for (const c of items) {
      const colVal = (c.path || c.name || "").trim();
      if (!colVal) continue;
      const opt = el(colSelect, "option", { text: colVal });
      opt.value = colVal;
      if (colVal === curCol || c.name === curCol || c.key === curCol) {
        opt.selected = true;
        seenCur = true;
      }
    }
    if (!seenCur && curCol) {
      const fb = el(colSelect, "option", { text: curCol });
      fb.value = curCol;
      fb.selected = true;
    }
    if (curCol === "") colSelect.value = "";
  };
  fillCollections(host.getCachedCollections());
  colSelect.addEventListener("change", () => {
    const prev = readStringSetting(s, "fetch_default_collection", "");
    void persistConfigField(
      host,
      "fetch_default_collection",
      colSelect.value,
      colStatus,
      () => {
        colSelect.value = prev;
      }
    );
  });

  // Row 4: Collapsed disclosure — Proxy, Unpaywall & Publisher TDM keys
  const advDisc = el(advSec, "details", {
    cls: "pf-set-disclosure",
    attr: { "data-pf-testid": "v21-fetch-advanced-disclosure" },
  });
  el(advDisc, "summary", {
    text: isZh ? "代理与出版商密钥" : "Proxy & publisher keys",
  });
  const advBody = el(advDisc, "div", { cls: "pf-set-disclosure-body" });

  const proxyRow = createRow(advBody, {
    label: isZh ? "HTTP / SOCKS5 代理" : "HTTP / SOCKS5 proxy",
  });
  const proxyInput = el(proxyRow.ctrl, "input", {
    cls: "pf-set-input is-mono",
    attr: {
      type: "text",
      placeholder: "http://127.0.0.1:7890",
      "data-pf-testid": "v21-fetch-proxy-input",
    },
  }) as HTMLInputElement;
  const proxyStatus = el(proxyRow.ctrl, "span", {
    cls: "pf-set-inline-status",
  });
  proxyInput.addEventListener("change", () => {
    if (cli) invalidateV21ClientCaches(cli, "fetch");
    void cli
      ?.nativeFetchConfigure?.({ network_proxy: proxyInput.value.trim() })
      .then((r) => {
        setInlineStatus(
          proxyStatus,
          r ? "ok" : "err",
          r ? (isZh ? "已保存" : "Saved") : isZh ? "失败" : "Failed"
        );
        if (r) {
          if (cli) invalidateV21ClientCaches(cli, "fetch");
          if (netPill.isConnected) runDiag(true, true);
          else dispatchFetchStatusChanged();
        }
      });
  });

  const emailRow = createRow(advBody, {
    label: isZh ? "Unpaywall 邮箱" : "Unpaywall email",
    field: "fetch_unpaywall_email",
  });
  const emailInput = el(emailRow.ctrl, "input", {
    cls: "pf-set-input",
    attr: {
      type: "email",
      placeholder: "researcher@university.edu",
      "data-pf-testid": "v21-fetch-unpaywall-email-input",
    },
  }) as HTMLInputElement;
  emailInput.value = readStringSetting(s, "fetch_unpaywall_email", "");
  const emailStatus = el(emailRow.ctrl, "span", {
    cls: "pf-set-inline-status",
  });
  emailInput.addEventListener("change", () => {
    const v = emailInput.value.trim();
    if (v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) {
      applyReactionToSlot(
        emailStatus,
        {
          code: "config.invalid",
          stage: "save",
          hasInlineSlot: true,
          rawMessage: isZh
            ? "请输入有效的邮箱地址"
            : "Enter a valid email address",
        },
        isZh
      );
      return;
    }
    const prev = readStringSetting(s, "fetch_unpaywall_email", "");
    void persistConfigField(
      host,
      "fetch_unpaywall_email",
      v,
      emailStatus,
      () => {
        emailInput.value = prev;
      }
    );
    if (cli) invalidateV21ClientCaches(cli, "fetch");
    void cli?.nativeFetchConfigure?.({ unpaywall_email: v }).then((r) => {
      if (r) {
        if (cli) invalidateV21ClientCaches(cli, "fetch");
        if (netPill.isConnected) runDiag(true, true);
        else dispatchFetchStatusChanged();
      }
    });
  });

  for (const pk of PUBLISHER_KEY_FIELDS) {
    const kRow = createRow(advBody, { label: pk.label });
    kRow.row.classList.add("is-key-row");
    const kTooltip = isZh ? pk.tooltipZh : pk.tooltipEn;
    const kLabelWrap = el(kRow.copy, "span", { cls: "pf-set-key-label-wrap" });
    const lbl = kRow.copy.querySelector<HTMLElement>(".pf-set-row-label");
    if (lbl) {
      if (kTooltip) lbl.title = kTooltip;
      kLabelWrap.appendChild(lbl);
    }
    appendKeyLink(
      kLabelWrap,
      pk.url,
      isZh,
      `v21-fetch-key-${pk.flag}-link`,
      kTooltip
    );
    const kInput = el(kRow.ctrl, "input", {
      cls: "pf-set-input is-mono",
      attr: {
        type: "password",
        autocomplete: "off",
        placeholder: `${pk.label} key`,
        "data-pf-testid": `v21-fetch-key-${pk.flag}-input`,
      },
    }) as HTMLInputElement;
    const kToggle = el(kRow.ctrl, "button", {
      cls: "pf-set-btn is-ghost",
      text: isZh ? "显示" : "Show",
      attr: {
        type: "button",
        "aria-pressed": "false",
        "data-pf-testid": `v21-fetch-key-${pk.flag}-toggle`,
      },
    }) as HTMLButtonElement;
    kToggle.addEventListener("click", () => {
      const show = kInput.type === "password";
      kInput.type = show ? "text" : "password";
      kToggle.textContent = show
        ? isZh
          ? "隐藏"
          : "Hide"
        : isZh
          ? "显示"
          : "Show";
      kToggle.setAttribute("aria-pressed", String(show));
    });
    const kStatus = el(kRow.ctrl, "span", {
      cls: "pf-set-inline-status",
      attr: { "data-pf-testid": `v21-fetch-key-${pk.flag}-status` },
    });
    const kSave = el(kRow.ctrl, "button", {
      cls: "pf-set-btn",
      text: isZh ? "保存" : "Save",
      attr: {
        type: "button",
        "data-pf-testid": `v21-fetch-key-${pk.flag}-save`,
      },
    }) as HTMLButtonElement;
    const kClear = el(kRow.ctrl, "button", {
      cls: "pf-set-btn is-ghost",
      text: isZh ? "清除" : "Clear",
      attr: {
        type: "button",
        "data-pf-testid": `v21-fetch-key-${pk.flag}-clear`,
      },
    }) as HTMLButtonElement;
    kClear.addEventListener("click", () => {
      if (!cli?.nativeFetchConfigure) {
        setInlineStatus(
          kStatus,
          "warn",
          isZh ? "本地引擎未连接" : "Engine offline"
        );
        return;
      }
      kClear.disabled = kSave.disabled = true;
      void cli
        .nativeFetchConfigure({ [pk.field]: "" })
        .then((r) => {
          if (r) {
            kInput.value = "";
            setInlineStatus(kStatus, "idle", isZh ? "已清除" : "Cleared", true);
            invalidateV21ClientCaches(cli, "fetch");
            if (netPill.isConnected) runDiag(true, true);
            else dispatchFetchStatusChanged();
          } else {
            setInlineStatus(
              kStatus,
              "err",
              isZh ? "清除失败，请重试" : "Failed to clear — retry"
            );
          }
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err ?? "");
          setInlineStatus(
            kStatus,
            "err",
            msg
              ? isZh
                ? `清除失败：${msg.slice(0, 80)}`
                : `Failed to clear: ${msg.slice(0, 80)}`
              : isZh
                ? "清除失败"
                : "Failed to clear"
          );
        })
        .finally(() => {
          kClear.disabled = kSave.disabled = false;
        });
    });
    kSave.addEventListener("click", () => {
      const val = kInput.value.trim();
      if (!val) {
        setInlineStatus(
          kStatus,
          "warn",
          isZh ? "请先输入 API 密钥" : "Enter an API key first"
        );
        return;
      }
      if (!cli?.nativeFetchConfigure) {
        setInlineStatus(
          kStatus,
          "warn",
          isZh ? "本地引擎未连接" : "Engine offline"
        );
        return;
      }
      kSave.disabled = kClear.disabled = true;
      invalidateV21ClientCaches(cli, "fetch");
      void cli
        .nativeFetchConfigure({ [pk.field]: val })
        .then((r) => {
          if (r) {
            kInput.value = "";
            setInlineStatus(kStatus, "ok", isZh ? "已保存" : "Saved");
            invalidateV21ClientCaches(cli, "fetch");
            if (netPill.isConnected) runDiag(true, true);
            else dispatchFetchStatusChanged();
          } else {
            setInlineStatus(
              kStatus,
              "err",
              isZh ? "保存失败，请检查配置并重试" : "Save failed — retry"
            );
          }
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err ?? "");
          setInlineStatus(
            kStatus,
            "err",
            msg
              ? isZh
                ? `保存失败：${msg.slice(0, 80)}`
                : `Save failed: ${msg.slice(0, 80)}`
              : isZh
                ? "保存失败"
                : "Save failed"
          );
        })
        .finally(() => {
          kSave.disabled = kClear.disabled = false;
        });
    });
  }

  const loadSchools = (force = false) => {
    if (cli && typeof cli.nativeFetchSchools === "function") {
      void fetchSchoolsCached(cli, force).then((schools) => {
        if (schoolSelect.isConnected && schools?.length) {
          fillSchools(schools);
        }
      });
    }
  };
  fetchInstallBtn.addEventListener("click", () => {
    const installer =
      host.installCompanionBinary ??
      ((id: "embed" | "ocr" | "fetch" | "trans") =>
        ensureCompanionBinaryById(id, { forceCheck: true }));
    fetchInstallBtn.disabled = true;
    setInlineStatus(netPill, "idle", isZh ? "安装中…" : "Installing…");
    void installer("fetch")
      .then((installedPath) => {
        if (!netPill.isConnected) return;
        if (installedPath) {
          invalidateV21ClientCaches(cli, "fetch");
          invalidateV21ClientCaches(cli, "kernel");
          setFetchInstallVisible(false);
          runDiag(true);
          loadSchools(true);
        } else {
          setInlineStatus(
            netPill,
            "err",
            isZh
              ? "安装未完成，请重试或检查代理"
              : "Install failed — retry or check proxy"
          );
        }
      })
      .catch((err) => {
        if (!netPill.isConnected) return;
        const msg = err instanceof Error ? err.message : String(err ?? "");
        setInlineStatus(
          netPill,
          "err",
          msg
            ? isZh
              ? `安装失败：${msg.slice(0, 80)}`
              : `Install failed: ${msg.slice(0, 80)}`
            : isZh
              ? "安装失败"
              : "Install failed"
        );
      })
      .finally(() => {
        fetchInstallBtn.disabled = false;
      });
  });

  // Frame-0 cache seeding: immediately paint last-known schools & diagnostics
  // (zero 137ms "自定义" / "检测中…" flash), then refresh quietly if >5s old.
  const cachedFetch = cli ? fetchTabCacheByClient.get(cli) : undefined;
  if (cachedFetch?.schools?.length) {
    fillSchools(cachedFetch.schools);
  }
  if (cachedFetch?.diag) {
    lastObservedDiagSig = computeDiagSig(cachedFetch.diag);
    lastObservedWebvpnValid = cachedFetch.diag.webvpn_valid;
    paintDiag(cachedFetch.diag);
  }
  runDiag(false);
  loadSchools(false);

  if (typeof window !== "undefined") {
    const onFetchStatusChanged = (ev?: Event) => {
      if (!netPill.isConnected) {
        window.removeEventListener(
          "paperforge:fetch-status-changed",
          onFetchStatusChanged
        );
        return;
      }
      const detail = (ev as CustomEvent<{ origin?: string }> | undefined)
        ?.detail;
      if (detail?.origin === settingsOriginId) {
        return;
      }
      if (cli) invalidateV21ClientCaches(cli, "fetch");
      runDiag(true, false);
    };
    window.addEventListener(
      "paperforge:fetch-status-changed",
      onFetchStatusChanged
    );
    host.registerCleanup?.(() => {
      window.removeEventListener(
        "paperforge:fetch-status-changed",
        onFetchStatusChanged
      );
    });
  }

  const cachedFetchCols = host.getCachedCollections();
  const curFetchDirTrimmed = (s.zotero_data_dir || "").trim();
  const cachedFetchDirTrimmed = (host.getCachedCollectionsDir?.() || "").trim();
  const hasFreshFetchCols =
    cachedFetchCols.length > 0 &&
    (!curFetchDirTrimmed || cachedFetchDirTrimmed === curFetchDirTrimmed);
  if (
    !hasFreshFetchCols &&
    cli &&
    typeof cli.nativeZoteroCollections === "function"
  ) {
    void fetchZoteroCollectionsCached(
      cli,
      s.zotero_data_dir || undefined,
      false
    ).then((mapped) => {
      if (!colSelect.isConnected || mapped.length === 0) return;
      host.recordDetectedCollections?.(s.zotero_data_dir || undefined, mapped);
      fillCollections(mapped);
    });
  }
}

/** Tab 6: 存储与维护 (`kernel_storage`) — Storage first; dirs/MCP/kernel telemetry collapsed under Advanced. */
export function renderV21KernelStorageTab(
  containerEl: HTMLElement,
  host: V21SettingsHost
): void {
  const isZh = host.isZh;
  const s = host.settings;
  const panel = el(containerEl, "div", {
    cls: "pf-set-panel",
    attr: {
      role: "tabpanel",
      id: "pf-v21-panel-kernel_storage",
      "aria-labelledby": "pf-v21-tab-kernel_storage",
      "data-pf-testid": "v21-panel-kernel-storage",
    },
  });

  // ── Section 1: Unified State-Driven Vault Health (`FS-2026-008C`) ──
  if (host.renderVaultHealthBody) {
    const vhWrap = el(panel, "div", { cls: "pf-vh-mount" });
    host.renderVaultHealthBody(vhWrap);
  }

  // ── Section 2: Startup boost row (StorageExplorer immediately below owns the "存储空间与回收站" heading!) ──
  const optSec = el(panel, "section", {
    cls: "pf-set-section",
    attr: { "data-pf-testid": "v21-storage-section" },
  });
  const optRow = createRow(optSec, {
    label: isZh ? "Obsidian 开库加速" : "Obsidian startup boost",
    desc: isZh
      ? "安全忽略机器生成的解析文件，减少开库索引耗时"
      : "Safely ignore generated parser artifacts during vault indexing",
    testId: "v21-obsidian-ignore-row",
  });
  optRow.row.title = isZh
    ? "安全追加 PaperForge 机器文件规则至 .obsidian/app.json 的 userIgnoreFilters（不覆盖已有规则）"
    : "Safely appends PaperForge machine-file filters to .obsidian/app.json userIgnoreFilters without wiping existing rules";
  const optStatus = el(optRow.ctrl, "span", {
    cls: "pf-set-inline-status",
    attr: { "data-pf-testid": "v21-obsidian-ignore-status" },
  });
  const optBtn = el(optRow.ctrl, "button", {
    cls: "pf-set-btn",
    text: isZh ? "优化索引" : "Optimize",
    attr: { type: "button", "data-pf-testid": "v21-obsidian-ignore-btn" },
  }) as HTMLButtonElement;
  optBtn.addEventListener("click", () => {
    if (!host.optimizeObsidianIgnore) {
      setInlineStatus(optStatus, "warn", isZh ? "不可用" : "Unavailable");
      return;
    }
    optBtn.disabled = true;
    void host
      .optimizeObsidianIgnore(PF_OBSIDIAN_IGNORE_PATTERNS)
      .then((res) => {
        setInlineStatus(
          optStatus,
          res.ok ? "ok" : "err",
          res.ok
            ? isZh
              ? `已优化 · 跳过 ${res.total} 类机器文件`
              : `Optimized · ${res.total} rules`
            : res.error || (isZh ? "优化失败" : "Failed")
        );
      })
      .finally(() => {
        optBtn.disabled = false;
      });
  });

  // Mount storage explorer directly outside `.pf-set-group` to avoid box-in-box clutter.
  const explorerHost = el(panel, "div", {
    cls: "pf-vh-storage-host",
    attr: { "data-pf-testid": "v21-storage-explorer-host" },
  });
  host.renderStorageBody(explorerHost);

  // ── Collapsed Advanced & Developer Options (dirs, MCP, kernel telemetry, diagnostics) ──
  const advWrapSec = createSection(
    panel,
    isZh ? "高级与开发者选项" : "Advanced & Developer",
    "v21-advanced-dev-section"
  );
  const advDisc = el(advWrapSec, "details", {
    cls: "pf-set-disclosure",
    attr: { "data-pf-testid": "v21-advanced-dev-disclosure" },
  });
  el(advDisc, "summary", {
    text: isZh
      ? "目录路径、MCP 接入与内核诊断"
      : "Vault paths, MCP integration & kernel diagnostics",
  });
  const advBody = el(advDisc, "div", { cls: "pf-set-disclosure-body" });

  // Kernel telemetry strip (moved out of global top bar into collapsed diagnostics)
  renderKernelStateStrip(advBody, host);

  // Vault directories (.paperforge / Resources / Literature / Bases)
  const dirSec = createSection(
    advBody,
    isZh ? "Vault 目录结构" : "Vault Directories",
    "v21-vault-dirs-section"
  );
  for (const [key, labelZh, labelEn, fallback] of [
    ["system_dir", "系统目录", "System directory", ".paperforge"],
    ["resources_dir", "资源目录", "Resources directory", "Resources"],
    ["literature_dir", "文献目录", "Literature directory", "Literature"],
    ["base_dir", "Base 目录", "Base directory", "Bases"],
  ] as const) {
    const row = createRow(dirSec, {
      label: isZh ? labelZh : labelEn,
      field: key,
    });
    const input = el(row.ctrl, "input", {
      cls: "pf-set-input is-mono",
      attr: {
        type: "text",
        placeholder: fallback,
        "data-pf-testid": `v21-dir-${key}`,
      },
    }) as HTMLInputElement;
    input.value = readStringSetting(s, key, fallback);
    const st = el(row.ctrl, "span", { cls: "pf-set-inline-status" });
    input.addEventListener("change", () => {
      const prev = readStringSetting(s, key, fallback);
      const next = input.value.trim() || fallback;
      void persistConfigField(host, key, next, st, () => {
        input.value = prev;
      });
    });
  }

  // Agent / MCP (single consolidated row)
  const agSec = createSection(
    advBody,
    isZh ? "AI Agent 与 MCP" : "AI Agent & MCP",
    "v21-agent-section"
  );
  const snapshot = host.getAgentPresenceSnapshot?.();
  const detectedClients: string[] = [];
  const seenClientLabels = new Set<string>();
  const pushClientName = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (!trimmed || isSyntheticAgentClient(trimmed)) return;
    const label =
      AGENT_LABELS[trimmed.toLowerCase()] || formatAgentClientName(trimmed);
    if (!seenClientLabels.has(label)) {
      seenClientLabels.add(label);
      detectedClients.push(label);
    }
  };
  const targetPlatforms: string[] = [];
  const seenPlatforms = new Set<string>();
  const pushPlatformId = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const id = raw.trim().toLowerCase();
    if (!id || isSyntheticAgentClient(id) || seenPlatforms.has(id)) return;
    seenPlatforms.add(id);
    targetPlatforms.push(id);
  };
  if (snapshot) {
    if (Array.isArray(snapshot.active_sessions)) {
      for (const sess of snapshot.active_sessions) {
        pushClientName(sess?.client_name);
        pushPlatformId(sess?.client_name);
      }
    }
    if (Array.isArray(snapshot.configured_platforms)) {
      for (const p of snapshot.configured_platforms) {
        pushClientName(p);
        pushPlatformId(p);
      }
    }
    if (Array.isArray(snapshot.historical_clients)) {
      for (const h of snapshot.historical_clients) {
        pushClientName(h);
      }
    }
    if (typeof snapshot.last_client_name === "string") {
      pushClientName(snapshot.last_client_name);
    }
  }
  const detectedDesc =
    detectedClients.length > 0
      ? isZh
        ? `已接入 ${detectedClients.join(" · ")}`
        : `Connected: ${detectedClients.join(" · ")}`
      : isZh
        ? "未检测到 AI 助手"
        : "No AI assistant detected";
  const mcpRow = createRow(agSec, {
    label: isZh ? "MCP 与 AI 助手接入" : "MCP & AI assistants",
    desc: detectedDesc,
    testId: "v21-agent-mcp-row",
  });
  const mcpStatus = el(mcpRow.ctrl, "span", {
    cls: "pf-set-inline-status",
    attr: { "data-pf-testid": "v21-agent-mcp-status" },
  });
  const mcpBtn = el(mcpRow.ctrl, "button", {
    cls: "pf-set-btn",
    text: isZh ? "配置 AI 助手" : "Configure AI Assistant",
    attr: { type: "button", "data-pf-testid": "v21-mcp-install-btn" },
  }) as HTMLButtonElement;
  mcpBtn.addEventListener("click", () => {
    const cli = host.getClient();
    if (!cli || typeof cli.mcpInstall !== "function") {
      setInlineStatus(mcpStatus, "warn", isZh ? "接口暂不可用" : "Unavailable");
      return;
    }
    const installTargets =
      targetPlatforms.length > 0
        ? targetPlatforms
        : [s.agent_platform || "opencode"];
    mcpBtn.disabled = true;
    setInlineStatus(mcpStatus, "idle", isZh ? "配置中…" : "Installing…");
    void Promise.allSettled(installTargets.map((p) => cli.mcpInstall(p)))
      .then((results) => {
        const succeeded = installTargets.filter(
          (_, idx) => results[idx].status === "fulfilled"
        );
        if (succeeded.length > 0) {
          const labels = succeeded.map(
            (id) => AGENT_LABELS[id] || formatAgentClientName(id)
          );
          setInlineStatus(
            mcpStatus,
            "ok",
            isZh
              ? `已配置 ${labels.join(" · ")}`
              : `Configured ${labels.join(" · ")}`
          );
        } else {
          const firstErr = results.find((r) => r.status === "rejected") as
            | PromiseRejectedResult
            | undefined;
          applyReactionToSlot(
            mcpStatus,
            {
              stage: "general",
              hasInlineSlot: true,
              rawMessage: firstErr?.reason ?? "MCP install failed",
            },
            isZh
          );
        }
      })
      .finally(() => {
        mcpBtn.disabled = false;
      });
  });

  // Reconcile local index & view cache (moved inside Advanced — no workspace_registry jargon!)
  const recCli = host.getClient();
  if (recCli && typeof recCli.reconcileVault === "function") {
    const recRow = createRow(agSec, {
      label: isZh ? "重建本地索引与视图缓存" : "Rebuild local index cache",
      desc: isZh
        ? "同步本地检索索引与默认视图，不改动笔记与批注"
        : "Reconcile local index & default views without modifying notes",
      testId: "v21-reconcile-local-cache-row",
    });
    const recStatus = el(recRow.ctrl, "span", { cls: "pf-set-inline-status" });
    const recBtn = el(recRow.ctrl, "button", {
      cls: "pf-set-btn",
      text: isZh ? "立即重建" : "Rebuild",
      attr: { type: "button", "data-pf-testid": "v21-reconcile-cache-btn" },
    }) as HTMLButtonElement;
    recBtn.addEventListener("click", () => {
      recBtn.disabled = true;
      setInlineStatus(recStatus, "idle", isZh ? "重建中…" : "Rebuilding…");
      void recCli
        .reconcileVault(true)
        .then(() => {
          setInlineStatus(recStatus, "ok", isZh ? "已重建" : "Rebuilt");
        })
        .catch((err) => {
          applyReactionToSlot(
            recStatus,
            {
              stage: "general",
              hasInlineSlot: true,
              rawMessage: err,
            },
            isZh
          );
        })
        .finally(() => {
          recBtn.disabled = false;
        });
    });
  }

  // Version / Upgrade / Diagnostic
  const verSec = createSection(
    advBody,
    isZh ? "版本与诊断" : "Version & Diagnostics"
  );
  const verRow = createRow(verSec, {
    label: `PaperForge v${host.version}`,
    desc: isZh ? "导出脱敏诊断信息" : "Copy redacted diagnostics",
  });
  if (host.hasPendingUpgrade?.() && host.openUpgradeModal) {
    const upgBtn = el(verRow.ctrl, "button", {
      cls: "pf-set-btn is-primary",
      text: isZh ? "升级库结构" : "Upgrade vault",
      attr: { type: "button", "data-pf-testid": "v21-open-upgrade-btn" },
    });
    upgBtn.addEventListener("click", () => host.openUpgradeModal!());
  }
  const diagBtn = el(verRow.ctrl, "button", {
    cls: "pf-set-btn",
    text: isZh ? "复制诊断" : "Copy diagnostic",
    attr: { type: "button", "data-pf-testid": "v21-copy-diagnostic-btn" },
  });
  diagBtn.addEventListener("click", () => host.copyDiagnostic());
}
