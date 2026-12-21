/**
 * PaperForge 2.1.0 — Minimalist Hairline Settings Layout (6 Flat Tabs)
 *
 * Strictly aligned 1:1 with canonical SDK config fields in
 * `crates/paperforge-daemon/src/config_ops.rs` & `tool_bridges.rs`.
 * ZERO fake/ghost toggles. ZERO card-in-card nesting.
 * All errors routed cleanly through `resolveUiReaction` (no double-toasts,
 * save-stage strictly separated from test-stage).
 */

import type {
  KernelStateDto,
  PaperForgeClient,
} from "./client/paperforge-client";
import type { PaperForgeSettings } from "./constants";
import { resolveUiReaction } from "./services/ui-reaction-registry";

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
  { id: "kernel_storage", labelZh: "内核与存储", labelEn: "Kernel & Storage" },
];

export const V21_TAB_IDS: readonly string[] = V21_SETTINGS_TABS.map(
  (t) => t.id
);

export type OcrProviderId = "paddleocr" | "mineru" | "native_pdf";
export type MineruOcrModeId = "auto" | "txt" | "ocr";
export type VectorProviderTypeId = "onnx_local" | "openai_sdk" | "requests";
export type TransDefaultViewId =
  | "original"
  | "overlay"
  | "bilingual"
  | "side_by_side";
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

const EMBED_REMOTE_PRESETS = [
  {
    id: "siliconflow",
    label: "SiliconFlow",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "BAAI/bge-m3",
  },
  {
    id: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "text-embedding-3-small",
  },
  {
    id: "ollama",
    label: "Ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "nomic-embed-text",
  },
] as const;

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
  /** Render existing Control Center overview body (preserves decision tree & quick filter). */
  renderOverviewBody: (el: HTMLElement) => void;
  /** Render existing Appearance controls (preserves exact appearance testids & rollback). */
  renderAppearanceBody: (el: HTMLElement) => void;
  /** Render existing Storage Explorer body (`.pf-storage-tab`). */
  renderStorageBody: (el: HTMLElement) => void;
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
  /** Trigger rebuild vector index. */
  rebuildVectorIndex?: () => Promise<{ ok: boolean; message: string }>;
  /** Cached daemon kernel state (may be null on cold open). */
  getKernelState: () => KernelStateDto | null;
  /** Persist fetched kernel state onto host cache. */
  setKernelState: (next: KernelStateDto | null) => void;
  /** Test connection helper (for OCR / Embed test buttons). */
  formatConnectionError: (raw: string, kind: "ocr" | "embed") => string;
  /** Check whether a migration banner is currently active. */
  isConfigMigrationRequired: () => boolean;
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
  text: string
): void {
  slot.className =
    tone === "idle"
      ? "pf-set-inline-status"
      : `pf-set-inline-status is-${tone}`;
  slot.textContent = "";
  if (!text) return;
  if (tone !== "idle") {
    el(slot, "span", { cls: `pf-set-dot is-${tone}` });
  }
  el(slot, "span", { text });
}

function applyReactionToSlot(
  slot: HTMLElement,
  input: Parameters<typeof resolveUiReaction>[0]
): void {
  const rx = resolveUiReaction({ ...input, hasInlineSlot: true });
  const tone =
    rx.severity === "warning"
      ? "warn"
      : rx.severity === "info"
        ? "idle"
        : "err";
  setInlineStatus(slot, tone, rx.inlineMessage || rx.humanMessage);
}

async function persistConfigField(
  host: V21SettingsHost,
  key: string,
  value: string | boolean,
  statusSlot: HTMLElement,
  onRevert?: () => void
): Promise<boolean> {
  const prev = (host.settings as Record<string, unknown>)[key];
  try {
    const cli = host.getClient();
    if (cli && typeof cli.configSet === "function") {
      await cli.configSet(key, value);
    }
    writeSetting(host.settings, key, value);
    await host.saveSettings();
    setInlineStatus(statusSlot, "ok", host.isZh ? "已保存" : "Saved");
    return true;
  } catch (err) {
    writeSetting(host.settings, key, prev);
    onRevert?.();
    const code = String((err as { code?: unknown })?.code ?? "");
    applyReactionToSlot(statusSlot, {
      code: code || undefined,
      stage: "save",
      hasInlineSlot: true,
      rawMessage: (err as { message?: unknown })?.message ?? err,
    });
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
  testId?: string
): HTMLElement {
  const sec = el(parent, "section", {
    cls: "pf-set-section",
    attr: testId ? { "data-pf-testid": testId } : undefined,
  });
  const head = el(sec, "div", { cls: "pf-set-section-head" });
  el(head, "h3", { cls: "pf-set-section-title", text: title });
  return sec;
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
): { root: HTMLElement; setActive: (v: T) => void } {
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
  for (const opt of options) {
    const isOn = opt.value === activeValue;
    const btn = el(root, "button", {
      cls: `pf-set-seg-btn${isOn ? " is-active" : ""}`,
      text: opt.label,
      attr: {
        type: "button",
        "aria-pressed": String(isOn),
        ...(opt.testId ? { "data-pf-testid": opt.testId } : {}),
      },
    }) as HTMLButtonElement;
    btn.addEventListener("click", () => {
      if (btn.disabled) return;
      onSelect(opt.value);
    });
    btns.set(opt.value, btn);
  }
  return { root, setActive };
}

/** Shared OS keyring credential row (never writes plaintext to data.json or argv). */
function renderKeyringSecretRow(
  parent: HTMLElement,
  host: V21SettingsHost,
  opts: {
    kind: "ocr" | "embedding" | "easyscholar" | "trans";
    label: string;
    desc: string;
    configuredFlag: string;
    placeholderUnset: string;
    testIdPrefix: string;
    onTest?: (statusSlot: HTMLElement) => Promise<void>;
    onSaved?: () => void;
  }
): HTMLElement {
  const { row, ctrl } = createRow(parent, {
    label: opts.label,
    desc: opts.desc,
    testId: `${opts.testIdPrefix}-row`,
  });
  const configured = Boolean(
    (host.settings as Record<string, unknown>)[opts.configuredFlag]
  );

  const input = el(ctrl, "input", {
    cls: "pf-set-input is-key",
    attr: {
      type: "password",
      autocomplete: "off",
      placeholder: configured
        ? host.isZh
          ? "••••••••（已存入密钥链）"
          : "•••••••• (saved in keyring)"
        : opts.placeholderUnset,
      "data-pf-testid": `${opts.testIdPrefix}-input`,
    },
  }) as HTMLInputElement;

  const eyeBtn = el(ctrl, "button", {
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

  const saveBtn = el(ctrl, "button", {
    cls: "pf-set-btn",
    text: configured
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
    testBtn = el(ctrl, "button", {
      cls: "pf-set-btn",
      text: host.isZh ? "测试" : "Test",
      attr: {
        type: "button",
        "data-pf-testid": `${opts.testIdPrefix}-test`,
      },
    }) as HTMLButtonElement;
  }

  const statusSlot = el(ctrl, "span", {
    cls: "pf-set-inline-status",
    attr: {
      role: "status",
      "aria-live": "polite",
      "data-pf-testid": `${opts.testIdPrefix}-status`,
    },
  });
  if (configured) {
    setInlineStatus(
      statusSlot,
      "ok",
      host.isZh ? "已验证 · 密钥链" : "Saved · Keyring"
    );
  }

  saveBtn.addEventListener("click", () => {
    const val = input.value.trim();
    if (!val) {
      applyReactionToSlot(statusSlot, {
        code: "empty_secret",
        stage: "save",
        hasInlineSlot: true,
        rawMessage: host.isZh ? "请输入 API Key" : "Enter an API key first",
      });
      return;
    }
    saveBtn.disabled = input.disabled = true;
    if (testBtn) testBtn.disabled = true;
    setInlineStatus(statusSlot, "idle", host.isZh ? "保存中…" : "Saving…");
    void (async () => {
      try {
        const res = await host.authSetSecret(opts.kind, val);
        if (!res.ok) {
          applyReactionToSlot(statusSlot, {
            code: res.code,
            stage: "save",
            hasInlineSlot: true,
            rawMessage: res.error || (host.isZh ? "保存失败" : "Save failed"),
          });
          return;
        }
        input.value = "";
        writeSetting(host.settings, opts.configuredFlag, true);
        await host.saveSettings();
        input.placeholder = host.isZh
          ? "••••••••（已存入密钥链）"
          : "•••••••• (saved in keyring)";
        saveBtn.textContent = host.isZh ? "更换" : "Replace";
        setInlineStatus(
          statusSlot,
          "ok",
          host.isZh ? "已保存 · 密钥链" : "Saved · Keyring"
        );
        opts.onSaved?.();
      } catch (err) {
        applyReactionToSlot(statusSlot, {
          code: String((err as { code?: unknown })?.code ?? "") || undefined,
          stage: "save",
          hasInlineSlot: true,
          rawMessage: (err as { message?: unknown })?.message ?? err,
        });
      } finally {
        saveBtn.disabled = input.disabled = false;
        if (testBtn) testBtn.disabled = false;
      }
    })();
  });

  if (testBtn && opts.onTest) {
    const runTest = opts.onTest;
    testBtn.addEventListener("click", () => {
      testBtn!.disabled = true;
      setInlineStatus(statusSlot, "idle", host.isZh ? "测试中…" : "Testing…");
      void runTest(statusSlot).finally(() => {
        testBtn!.disabled = false;
      });
    });
  }

  return row;
}

/** Render the 6-tab top navigation bar (no legacy redundant activity button). */
export function renderV21TopBar(
  containerEl: HTMLElement,
  host: V21SettingsHost,
  activeV21Tab: V21SettingsTabId
): HTMLElement {
  const topbar = el(containerEl, "div", {
    cls: "pf-set-topbar pf-cc-topbar",
    attr: { "data-pf-testid": "v21-settings-topbar" },
  });

  const brand = el(topbar, "div", { cls: "pf-set-brand pf-cc-topbar-left" });
  el(brand, "span", { cls: "pf-set-brand-name", text: "PaperForge" });
  el(brand, "span", { cls: "pf-set-brand-ver", text: `v${host.version}` });

  const tablist = el(topbar, "div", {
    cls: "pf-set-tabs pf-cc-topbar-center",
    attr: {
      role: "tablist",
      "aria-label": host.isZh ? "设置分类" : "Settings",
    },
  });

  for (const tab of V21_SETTINGS_TABS) {
    const selected = tab.id === activeV21Tab;
    const btn = el(tablist, "button", {
      cls: `pf-set-tab pf-cc-topbar-tab${selected ? " pf-cc-topbar-tab--active" : ""}`,
      text: host.isZh ? tab.labelZh : tab.labelEn,
      attr: {
        type: "button",
        role: "tab",
        "aria-selected": String(selected),
        "data-pf-tab": tab.id,
        "data-pf-v21-tab": tab.id,
      },
    }) as HTMLButtonElement;
    btn.addEventListener("click", () => {
      host.setActiveTab(tab.id);
    });
  }

  return topbar;
}

/** Render the 1-line `kernel.state` health strip below the tabs. */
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
    const daemonOk = caps?.daemon?.available ?? true;
    const daemonVer = caps?.daemon?.version || host.version || "2.1.0";
    const pyReq = caps?.python_optional?.required === true;
    const ocrOk = caps?.ocr_rs?.available ?? false;
    const embedOk = caps?.embed?.available ?? false;
    const transCap = (
      caps as Record<string, { available?: boolean }> | undefined
    )?.trans;
    const fetchCap = (
      caps as Record<string, { available?: boolean }> | undefined
    )?.fetch;
    const transOk = transCap?.available ?? false;
    const fetchOk = fetchCap?.available ?? false;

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

    addItem(
      daemonOk ? "ok" : "warn",
      host.isZh
        ? `Rust 内核 ${daemonVer} ${daemonOk ? "就绪" : "未连接"}`
        : `Rust Core ${daemonVer} ${daemonOk ? "ready" : "offline"}`,
      true
    );
    sep();
    addItem(
      pyReq ? "warn" : "ok",
      host.isZh
        ? pyReq
          ? "需 Python"
          : "零 Python"
        : pyReq
          ? "Python req."
          : "Zero Python"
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
    void cli
      .kernelState()
      .then((next) => {
        if (!next || !strip.isConnected) return;
        host.setKernelState(next);
        paint(next);
      })
      .catch(() => undefined);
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
    attr: { "data-pf-testid": "v21-panel-overview" },
  });
  host.renderOverviewBody(panel);

  const helpDisc = el(panel, "details", {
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
    attr: { "data-pf-testid": "v21-panel-zotero" },
  });

  const srcSec = createSection(
    panel,
    isZh ? "数据源与目录" : "Source & Data Directory"
  );

  // zotero_data_dir
  const dirRow = createRow(srcSec, {
    label: isZh ? "Zotero 数据目录" : "Zotero data directory",
    desc: isZh
      ? "包含 zotero.sqlite 与 storage/ 附件文件夹的路径。"
      : "Path containing zotero.sqlite and the storage/ folder.",
    field: "zotero_data_dir",
  });
  const dirInput = el(dirRow.ctrl, "input", {
    cls: "pf-set-input is-mono",
    attr: {
      type: "text",
      placeholder: isZh ? "留空自动探测" : "Auto-detect when blank",
      "data-pf-testid": "v21-zotero-dir-input",
    },
  }) as HTMLInputElement;
  dirInput.value = s.zotero_data_dir || "";
  const dirStatus = el(dirRow.ctrl, "span", { cls: "pf-set-inline-status" });
  const commitDir = (next: string) => {
    const prev = s.zotero_data_dir || "";
    const trimmed = next.trim();
    void persistConfigField(host, "zotero_data_dir", trimmed, dirStatus, () => {
      dirInput.value = prev;
    }).then((ok) => {
      if (ok) host.rescanZotero();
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
  });
  rescanBtn.addEventListener("click", () => {
    host.rescanZotero();
    host.refresh();
  });

  // zotero_source_mode
  const modeRow = createRow(srcSec, {
    label: isZh ? "读取模式" : "Source mode",
    desc: isZh
      ? "推荐无锁 SQLite 只读直读；JSON 导出仅作兼容备用。"
      : "Lock-free read-only SQLite is recommended; JSON export is legacy fallback.",
    field: "zotero_source_mode",
  });
  const modeStatus = el(modeRow.ctrl, "span", { cls: "pf-set-inline-status" });
  const curSourceMode: ZoteroSourceModeId =
    s.zotero_source_mode === "bbt" ? "bbt" : "sqlite";
  const modeSeg = createSegmentedControl<ZoteroSourceModeId>(
    modeRow.ctrl,
    [
      { value: "sqlite", label: "SQLite" },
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
      desc: isZh
        ? "留空表示全部集合；勾选后仅同步所选 Zotero 集合。"
        : "Leave empty to sync all; check items to scope import.",
      stacked: true,
      field: "zotero_selected_collections",
      testId: "v21-zotero-collections-row",
    });
    const listWrap = el(colRow.ctrl, "div", { cls: "pf-set-col-list" });
    const colStatus = el(colRow.ctrl, "span", { cls: "pf-set-inline-status" });

    const renderCols = (items: V21ZoteroCollectionItem[]) => {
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
      const selected = new Set(
        Array.isArray(s.zotero_selected_collections)
          ? s.zotero_selected_collections
          : []
      );
      for (const col of items) {
        const label = el(listWrap, "label", { cls: "pf-set-col-item" });
        const left = el(label, "span", { cls: "pf-set-col-left" });
        const cb = el(left, "input", {
          attr: {
            type: "checkbox",
            "data-pf-col-key": col.key,
          },
        }) as HTMLInputElement;
        cb.checked = selected.has(col.key) || selected.has(col.name);
        el(left, "span", { text: col.name });
        const count = col.count ?? col.paper_count;
        if (typeof count === "number") {
          el(label, "span", { cls: "pf-set-col-count", text: String(count) });
        }
        cb.addEventListener("change", () => {
          if (cb.checked) selected.add(col.key);
          else {
            selected.delete(col.key);
            selected.delete(col.name);
          }
          const nextArr = Array.from(selected);
          s.zotero_selected_collections = nextArr;
          void persistConfigField(
            host,
            "zotero_selected_collections",
            nextArr.join(","),
            colStatus
          );
        });
      }
    };

    renderCols(host.getCachedCollections());
    const cli = host.getClient();
    if (cli && typeof cli.nativeZoteroCollections === "function") {
      void cli
        .nativeZoteroCollections(s.zotero_data_dir || undefined)
        .then((res) => {
          if (!listWrap.isConnected || !res?.collections?.length) return;
          const mapped: V21ZoteroCollectionItem[] = res.collections.map(
            (c) => ({
              key: String((c as { key?: string; name?: string }).key || c.name),
              name: String(c.name),
              count:
                (c as { paper_count?: number; count?: number }).paper_count ??
                (c as { count?: number }).count,
              top_level: (c as { top_level?: boolean }).top_level,
            })
          );
          renderCols(mapped);
        })
        .catch(() => undefined);
    }

    // domain_mode
    const domRow = createRow(colSec, {
      label: isZh ? "目录组织方式" : "Domain layout",
      desc: isZh
        ? "按顶级集合分目录，或全部统一存放并使用 Base 筛选。"
        : "Separate folder per top collection, or single folder with Base filters.",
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
      ? "本地离线指标库始终可用；开启 EasyScholar 可补充最新分区/IF。"
      : "Local metrics work offline; EasyScholar enriches live rankings/IF.",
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
      desc: isZh
        ? "仅保存至系统密钥链，不写入 vault 文件。"
        : "Stored solely in the OS keyring, never in vault files.",
      configuredFlag: "_easyscholar_configured",
      placeholderUnset: isZh
        ? "输入 EasyScholar secretKey…"
        : "Enter EasyScholar key…",
      testIdPrefix: "v21-easyscholar-key",
    });
  }

  // Action row
  const actRow = createRow(panel, {
    label: isZh ? "同步操作" : "Sync Actions",
    desc: isZh
      ? "将当前 Zotero 设置写入配置并增量同步文献。"
      : "Apply current Zotero settings and run an incremental sync.",
  });
  const saveSyncBtn = el(actRow.ctrl, "button", {
    cls: "pf-set-btn is-primary",
    text: isZh ? "保存并同步" : "Save & Sync",
    attr: { type: "button", "data-pf-testid": "v21-zotero-save-sync" },
  });
  saveSyncBtn.addEventListener("click", () => host.applyLibraryAndSync());
  const syncNowBtn = el(actRow.ctrl, "button", {
    cls: "pf-set-btn",
    text: isZh ? "立即同步" : "Sync now",
    attr: { type: "button", "data-pf-testid": "v21-zotero-sync-now" },
  });
  syncNowBtn.addEventListener("click", () => host.runManualSync());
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
    attr: { "data-pf-testid": "v21-panel-ocr-embed" },
  });

  // ── Section 1: OCR (PaperForge-ocr) ──
  const ocrSec = createSection(
    panel,
    isZh ? "文献解析 (PaperForge-ocr)" : "Document Parsing (PaperForge-ocr)",
    "v21-ocr-section"
  );

  const curOcrRaw = readStringSetting(s, "ocr_provider", "paddleocr");
  const curOcr: OcrProviderId =
    curOcrRaw === "mineru"
      ? "mineru"
      : curOcrRaw === "native_pdf"
        ? "native_pdf"
        : "paddleocr";

  const provRow = createRow(ocrSec, {
    label: isZh ? "OCR 解析引擎" : "OCR provider",
    desc: isZh
      ? "选择云端结构化解析或零依赖本地 PDFium 文本提取。"
      : "Choose cloud layout OCR or zero-key offline PDFium text extraction.",
    field: "ocr_provider",
  });
  const provStatus = el(provRow.ctrl, "span", { cls: "pf-set-inline-status" });
  const provSeg = createSegmentedControl<OcrProviderId>(
    provRow.ctrl,
    [
      {
        value: "paddleocr",
        label: "PaddleOCR",
        testId: "v21-ocr-provider-paddleocr",
      },
      { value: "mineru", label: "MinerU", testId: "v21-ocr-provider-mineru" },
      {
        value: "native_pdf",
        label: isZh ? "离线 PDFium" : "Offline PDFium",
        testId: "v21-ocr-provider-native_pdf",
      },
    ],
    curOcr,
    (next) => {
      provSeg.setActive(next);
      void persistConfigField(host, "ocr_provider", next, provStatus, () =>
        provSeg.setActive(curOcr)
      ).then((ok) => {
        if (ok) host.refresh();
      });
    },
    isZh ? "OCR 解析引擎" : "OCR provider",
    "v21-ocr-provider-seg"
  );

  // API key row shown ONLY for cloud providers (hidden for native_pdf)
  if (curOcr === "paddleocr" || curOcr === "mineru") {
    renderKeyringSecretRow(ocrSec, host, {
      kind: "ocr",
      label:
        curOcr === "mineru"
          ? isZh
            ? "MinerU API 密钥"
            : "MinerU API Key"
          : isZh
            ? "PaddleOCR API 密钥"
            : "PaddleOCR API Key",
      desc: isZh
        ? "仅保存至系统密钥链（auth set ocr），点击测试验证连通性。"
        : "Saved in OS keyring (auth set ocr). Test verifies live reachability.",
      configuredFlag: "_paddleocr_configured",
      placeholderUnset:
        curOcr === "mineru"
          ? isZh
            ? "输入 MinerU Token…"
            : "Enter MinerU token…"
          : isZh
            ? "输入 PaddleOCR API Key…"
            : "Enter PaddleOCR API key…",
      testIdPrefix: "v21-ocr-key",
      onTest: async (slot) => {
        try {
          const cli = host.getClient();
          if (cli && typeof cli.ocrTestConnection === "function") {
            const res = await cli.ocrTestConnection();
            if (res?.passed) {
              setInlineStatus(slot, "ok", isZh ? "已连通" : "Connected");
            } else {
              applyReactionToSlot(slot, {
                stage: "test",
                hasInlineSlot: true,
                rawMessage:
                  res?.error ||
                  res?.fix ||
                  (isZh ? "连接未通过" : "Test failed"),
              });
            }
          } else {
            setInlineStatus(
              slot,
              "warn",
              isZh ? "引擎暂不可用" : "Engine unavailable"
            );
          }
        } catch (err) {
          applyReactionToSlot(slot, {
            code: String((err as { code?: unknown })?.code ?? "") || undefined,
            stage: "test",
            hasInlineSlot: true,
            rawMessage: host.formatConnectionError(
              String((err as { message?: unknown })?.message ?? err),
              "ocr"
            ),
          });
        }
      },
    });
  }

  // Conditional provider-specific row
  if (curOcr === "paddleocr") {
    const modelRow = createRow(ocrSec, {
      label: isZh ? "PaddleOCR 模型" : "PaddleOCR model",
      desc: isZh
        ? "默认 PaddleOCR-VL-1.6，与云端 Job 接口对应。"
        : "Defaults to PaddleOCR-VL-1.6 for cloud layout parsing.",
      field: "paddleocr_model",
      testId: "v21-paddleocr-model-row",
    });
    const mInput = el(modelRow.ctrl, "input", {
      cls: "pf-set-input is-mono",
      attr: {
        type: "text",
        placeholder: "PaddleOCR-VL-1.6",
        "data-pf-testid": "v21-paddleocr-model-input",
      },
    }) as HTMLInputElement;
    mInput.value = s.paddleocr_model || "PaddleOCR-VL-1.6";
    const mStatus = el(modelRow.ctrl, "span", { cls: "pf-set-inline-status" });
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
        ? "高级：自定义 PaddleOCR Job URL"
        : "Advanced: PaddleOCR Job URL",
    });
    const urlBody = el(urlDisc, "div", { cls: "pf-set-disclosure-body" });
    const uRow = createRow(urlBody, {
      label: "paddleocr_job_url",
      desc: isZh
        ? "仅自建/代理部署时需要修改。"
        : "Change only for self-hosted/proxied endpoints.",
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
  } else if (curOcr === "mineru") {
    const modeRaw = readStringSetting(s, "mineru_ocr_mode", "auto");
    const curMode: MineruOcrModeId =
      modeRaw === "txt" ? "txt" : modeRaw === "ocr" ? "ocr" : "auto";
    const mmRow = createRow(ocrSec, {
      label: isZh ? "MinerU 解析模式" : "MinerU OCR mode",
      desc: isZh
        ? "对应 MINERU_OCR_MODE：自动识别、纯文本层或强制 OCR。"
        : "Maps to MINERU_OCR_MODE: auto detect, text layer, or forced OCR.",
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
  } else {
    const pdfRow = createRow(ocrSec, {
      label: isZh ? "PDFium 离线引擎" : "PDFium offline engine",
      desc: isZh
        ? "本地零密钥直接提取 PDF 文本与页码，不消耗云端额度。"
        : "Extracts PDF text and page anchors locally with zero API key.",
      testId: "v21-native-pdf-status-row",
    });
    const slot = el(pdfRow.ctrl, "span", { cls: "pf-set-inline-status" });
    setInlineStatus(
      slot,
      "ok",
      isZh ? "PDFium 就绪 · 无需密钥" : "PDFium ready · No key needed"
    );
  }

  // ── Section 2: Embedding (PaperForge-embed) ──
  const embSec = createSection(
    panel,
    isZh ? "语义检索 (PaperForge-embed)" : "Semantic Search (PaperForge-embed)",
    "v21-embed-section"
  );

  // local_embedding_enabled toggle + real status/latency
  const localRow = createRow(embSec, {
    label: isZh
      ? "本地离线向量 (potion-multilingual-128M)"
      : "Local offline embeddings (potion-multilingual-128M)",
    desc: isZh
      ? "完全离线运行，零 API 费用；关闭时回退至下方远程向量接口。"
      : "Runs offline with zero API cost; disable to use a remote provider below.",
    field: "local_embedding_enabled",
  });
  const localStatus = el(localRow.ctrl, "span", {
    cls: "pf-set-inline-status",
    attr: { "data-pf-testid": "v21-local-embed-status" },
  });
  const localToggle = el(localRow.ctrl, "input", {
    cls: "pf-switch",
    attr: {
      type: "checkbox",
      role: "switch",
      "aria-label": isZh ? "启用本地离线向量" : "Enable local embeddings",
      "data-pf-testid": "v21-local-embed-toggle",
    },
  }) as HTMLInputElement;
  localToggle.checked = Boolean(s.local_embedding_enabled);
  localToggle.setAttribute("aria-checked", String(localToggle.checked));
  localToggle.addEventListener("change", () => {
    const next = localToggle.checked;
    const prev = Boolean(s.local_embedding_enabled);
    localToggle.setAttribute("aria-checked", String(next));
    void persistConfigField(
      host,
      "local_embedding_enabled",
      next,
      localStatus,
      () => {
        localToggle.checked = prev;
        localToggle.setAttribute("aria-checked", String(prev));
      }
    ).then((ok) => {
      if (ok && next) {
        void persistConfigField(
          host,
          "vector_db_provider_type",
          "onnx_local",
          localStatus
        ).then(() => host.refresh());
      } else if (ok) {
        host.refresh();
      }
    });
  });

  // vector_db_provider_type switcher
  const rawVecProv = String(s.vector_db_provider_type || "");
  const curVecProv: VectorProviderTypeId =
    rawVecProv === "onnx_local" || (!rawVecProv && s.local_embedding_enabled)
      ? "onnx_local"
      : rawVecProv === "requests"
        ? "requests"
        : "openai_sdk";

  const vecRow = createRow(embSec, {
    label: isZh ? "向量提供方" : "Vector provider",
    desc: isZh
      ? "选择本地 ONNX 引擎、OpenAI 兼容接口或自定义 HTTP 直连。"
      : "Choose local ONNX, OpenAI-compatible API, or custom HTTP requests.",
    field: "vector_db_provider_type",
  });
  const vecStatus = el(vecRow.ctrl, "span", { cls: "pf-set-inline-status" });
  const vecSeg = createSegmentedControl<VectorProviderTypeId>(
    vecRow.ctrl,
    [
      {
        value: "onnx_local",
        label: isZh ? "本地离线" : "Local ONNX",
        testId: "v21-vec-provider-onnx_local",
      },
      {
        value: "openai_sdk",
        label: isZh ? "OpenAI 兼容" : "OpenAI compat",
        testId: "v21-vec-provider-openai_sdk",
      },
      {
        value: "requests",
        label: isZh ? "自定义 HTTP" : "HTTP requests",
        testId: "v21-vec-provider-requests",
      },
    ],
    curVecProv,
    (next) => {
      vecSeg.setActive(next);
      void persistConfigField(
        host,
        "vector_db_provider_type",
        next,
        vecStatus,
        () => vecSeg.setActive(curVecProv)
      ).then((ok) => {
        if (!ok) return;
        const localNext = next === "onnx_local";
        void persistConfigField(
          host,
          "local_embedding_enabled",
          localNext,
          vecStatus
        ).then(() => host.refresh());
      });
    },
    isZh ? "向量提供方" : "Vector provider",
    "v21-vec-provider-seg"
  );

  // Conditional remote embedding fields (HIDDEN when onnx_local is active!)
  if (curVecProv !== "onnx_local") {
    const baseRow = createRow(embSec, {
      label: isZh ? "API Base URL" : "API Base URL",
      desc: isZh
        ? "支持快速填入 SiliconFlow、OpenAI 或本地 Ollama。"
        : "Use quick presets for SiliconFlow, OpenAI, or local Ollama.",
      stacked: true,
      field: "vector_db_api_base",
      testId: "v21-embed-remote-base-row",
    });
    const presetChips = el(baseRow.ctrl, "div", { cls: "pf-set-chips" });
    const baseInput = el(baseRow.ctrl, "input", {
      cls: "pf-set-input is-mono",
      attr: {
        type: "text",
        placeholder: "https://api.siliconflow.cn/v1",
        "data-pf-testid": "v21-embed-api-base-input",
      },
    }) as HTMLInputElement;
    baseInput.value = s.vector_db_api_base || "";
    const baseStatus = el(baseRow.ctrl, "span", {
      cls: "pf-set-inline-status",
    });
    baseInput.addEventListener("change", () => {
      const cleaned = baseInput.value
        .trim()
        .replace(/\/+$/, "")
        .replace(/\/embeddings$/i, "");
      baseInput.value = cleaned;
      const prev = s.vector_db_api_base || "";
      void persistConfigField(
        host,
        "vector_db_api_base",
        cleaned,
        baseStatus,
        () => {
          baseInput.value = prev;
        }
      );
    });

    const modelRow = createRow(embSec, {
      label: isZh ? "向量模型" : "Embedding model",
      desc: isZh
        ? "更换模型后请点击下方「重建索引」。"
        : "Rebuild the vector index below after changing models.",
      field: "vector_db_api_model",
      testId: "v21-embed-remote-model-row",
    });
    const modelInput = el(modelRow.ctrl, "input", {
      cls: "pf-set-input is-mono",
      attr: {
        type: "text",
        placeholder: "text-embedding-3-small",
        "data-pf-testid": "v21-embed-api-model-input",
      },
    }) as HTMLInputElement;
    modelInput.value = s.vector_db_api_model || "text-embedding-3-small";
    const modelStatus = el(modelRow.ctrl, "span", {
      cls: "pf-set-inline-status",
    });
    modelInput.addEventListener("change", () => {
      const prev = s.vector_db_api_model || "";
      void persistConfigField(
        host,
        "vector_db_api_model",
        modelInput.value.trim() || "text-embedding-3-small",
        modelStatus,
        () => {
          modelInput.value = prev;
        }
      );
    });

    for (const preset of EMBED_REMOTE_PRESETS) {
      const active =
        (s.vector_db_api_base || "").startsWith(preset.baseUrl) &&
        (s.vector_db_api_model || "") === preset.model;
      const chip = el(presetChips, "button", {
        cls: `pf-set-chip${active ? " is-active" : ""}`,
        text: preset.label,
        attr: {
          type: "button",
          "data-pf-testid": `v21-embed-preset-${preset.id}`,
        },
      });
      chip.addEventListener("click", () => {
        baseInput.value = preset.baseUrl;
        modelInput.value = preset.model;
        void persistConfigField(
          host,
          "vector_db_api_base",
          preset.baseUrl,
          baseStatus
        ).then(() =>
          persistConfigField(
            host,
            "vector_db_api_model",
            preset.model,
            modelStatus
          )
        );
      });
    }

    const dimDisc = el(embSec, "details", {
      cls: "pf-set-disclosure",
      attr: { "data-pf-testid": "v21-embed-dim-disclosure" },
    });
    el(dimDisc, "summary", {
      text: isZh
        ? "高级：手动指定向量维度"
        : "Advanced: override vector dimensions",
    });
    const dimBody = el(dimDisc, "div", { cls: "pf-set-disclosure-body" });
    const dimRow = createRow(dimBody, {
      label: "vector_db_dimensions",
      desc: isZh
        ? "留空由模型自动返回。"
        : "Leave blank to use the model default.",
      field: "vector_db_dimensions",
    });
    const dimInput = el(dimRow.ctrl, "input", {
      cls: "pf-set-input is-mono",
      attr: {
        type: "text",
        placeholder: isZh ? "自动" : "auto",
        "data-pf-testid": "v21-embed-dimensions-input",
      },
    }) as HTMLInputElement;
    dimInput.value = s.vector_db_dimensions || "";
    const dimStatus = el(dimRow.ctrl, "span", { cls: "pf-set-inline-status" });
    dimInput.addEventListener("change", () => {
      const prev = s.vector_db_dimensions || "";
      void persistConfigField(
        host,
        "vector_db_dimensions",
        dimInput.value.trim(),
        dimStatus,
        () => {
          dimInput.value = prev;
        }
      );
    });

    renderKeyringSecretRow(embSec, host, {
      kind: "embedding",
      label: isZh ? "Embedding API 密钥" : "Embedding API Key",
      desc: isZh
        ? "仅保存至系统密钥链（auth set embedding）。"
        : "Saved in OS keyring (auth set embedding).",
      configuredFlag: "_vector_db_configured",
      placeholderUnset: "sk-...",
      testIdPrefix: "v21-embed-key",
      onTest: async (slot) => {
        try {
          const cli = host.getClient();
          if (cli && typeof cli.embedTestConnection === "function") {
            const res = await cli.embedTestConnection();
            setInlineStatus(
              slot,
              "ok",
              `${res.dimension}d · ${res.latency_ms} ms`
            );
          } else {
            setInlineStatus(
              slot,
              "warn",
              isZh ? "引擎暂不可用" : "Engine unavailable"
            );
          }
        } catch (err) {
          applyReactionToSlot(slot, {
            code: String((err as { code?: unknown })?.code ?? "") || undefined,
            stage: "test",
            hasInlineSlot: true,
            rawMessage: host.formatConnectionError(
              String((err as { message?: unknown })?.message ?? err),
              "embed"
            ),
          });
        }
      },
    });
  }

  // Real index count + rebuild action row
  const idxRow = createRow(embSec, {
    label: isZh ? "向量索引状态" : "Vector index",
    desc: isZh
      ? "实时读取本地索引条数；更换模型后可一键重建。"
      : "Live index count; rebuild safely after switching embedding models.",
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
          setInlineStatus(idxStatus, res.ok ? "ok" : "err", res.message);
        })
        .catch((err) => {
          applyReactionToSlot(idxStatus, {
            stage: "general",
            hasInlineSlot: true,
            rawMessage: err,
          });
        })
        .finally(() => {
          rbBtn.disabled = false;
        });
    });
  }

  // Hydrate real embed status & latency asynchronously
  const cli = host.getClient();
  if (cli) {
    if (typeof cli.nativeEmbedStatus === "function") {
      void cli
        .nativeEmbedStatus()
        .then((st) => {
          if (!st || !localStatus.isConnected) return;
          if (st.available) {
            const ms =
              typeof (st as { latency_ms?: number }).latency_ms === "number"
                ? ` · ${(st as { latency_ms?: number }).latency_ms} ms`
                : "";
            setInlineStatus(
              localStatus,
              "ok",
              `${isZh ? "已就绪" : "Ready"}${ms}`
            );
          } else {
            setInlineStatus(
              localStatus,
              "idle",
              isZh ? "未安装本地模型" : "Not installed"
            );
          }
        })
        .catch(() => undefined);
    }
    if (typeof cli.embedStatus === "function") {
      void cli
        .embedStatus()
        .then((st) => {
          if (!st || !idxStatus.isConnected) return;
          const cnt =
            (
              st as {
                vector_count?: number;
                indexed_papers?: number;
                paper_count_index?: number;
              }
            ).vector_count ??
            (st as { indexed_papers?: number }).indexed_papers ??
            (st as { paper_count_index?: number }).paper_count_index;
          if (typeof cnt === "number") {
            setInlineStatus(
              idxStatus,
              cnt > 0 ? "ok" : "idle",
              isZh ? `已索引 ${cnt} 项` : `${cnt} indexed`
            );
          } else {
            setInlineStatus(
              idxStatus,
              "idle",
              isZh ? "索引待建立" : "Ready to index"
            );
          }
        })
        .catch(() => {
          if (idxStatus.isConnected) {
            setInlineStatus(idxStatus, "idle", isZh ? "离线" : "Offline");
          }
        });
    }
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
    attr: { "data-pf-testid": "v21-panel-reading-trans" },
  });

  // ── Section 1: PDF Viewer preferences ──
  const pdfSec = createSection(
    panel,
    isZh ? "PDF 阅读偏好" : "PDF Viewer Preferences",
    "v21-pdf-prefs-section"
  );

  const darkRow = createRow(pdfSec, {
    label: isZh ? "默认启用 Oklab 暗色阅读" : "Default Oklab dark mode",
    desc: isZh
      ? "深色模式下智能反转纸面背景，同时保护彩图与 MRI 不失真。"
      : "Inverts paper background in dark mode while preserving color figures.",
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
    desc: isZh
      ? "新建批注与页旁 Margin Rail 的初始语义色。"
      : "Initial color for new highlights and Margin Rail cards.",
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

  // ── Section 2: Translation (PaperForge-trans) ──
  const trSec = createSection(
    panel,
    isZh ? "双语翻译 (PaperForge-trans)" : "Translation (PaperForge-trans)",
    "v21-trans-section"
  );

  const trStatusRow = createRow(trSec, {
    label: isZh ? "paperforge-trans 伴生组件" : "paperforge-trans companion",
    desc: isZh
      ? "生成 trans-layout.json，支持四视图 0 ms 零重载切换。"
      : "Builds trans-layout.json for 0 ms switching across 4 reading modes.",
    testId: "v21-trans-status-row",
  });
  const trStatusSlot = el(trStatusRow.ctrl, "span", {
    cls: "pf-set-inline-status",
    attr: { "data-pf-testid": "v21-trans-companion-status" },
  });
  setInlineStatus(trStatusSlot, "idle", isZh ? "检测中…" : "Checking…");
  void safeRpcJson<CompanionStatusSnapshot>(
    host.getClient(),
    "native.trans.status"
  ).then((st) => {
    if (!trStatusSlot.isConnected) return;
    if (st?.available) {
      setInlineStatus(trStatusSlot, "ok", isZh ? "已就绪" : "Available");
    } else {
      setInlineStatus(trStatusSlot, "idle", isZh ? "未安装" : "Not installed");
    }
  });

  // trans_default_view
  const viewRaw = readStringSetting(s, "trans_default_view", "original");
  const curView: TransDefaultViewId =
    viewRaw === "overlay"
      ? "overlay"
      : viewRaw === "bilingual"
        ? "bilingual"
        : viewRaw === "side_by_side"
          ? "side_by_side"
          : "original";
  const viewRow = createRow(trSec, {
    label: isZh ? "默认翻译视图" : "Default translation view",
    desc: isZh
      ? "对应 trans_default_view：打开 PDF 时的初始排版模式。"
      : "Maps to trans_default_view when opening a paper.",
    field: "trans_default_view",
  });
  const viewStatus = el(viewRow.ctrl, "span", { cls: "pf-set-inline-status" });
  const viewSeg = createSegmentedControl<TransDefaultViewId>(
    viewRow.ctrl,
    [
      { value: "original", label: isZh ? "原文" : "Original" },
      { value: "overlay", label: isZh ? "原位覆盖" : "Overlay" },
      { value: "bilingual", label: isZh ? "沉浸双语" : "Bilingual" },
      { value: "side_by_side", label: isZh ? "同步并排" : "Side-by-side" },
    ],
    curView,
    (next) => {
      viewSeg.setActive(next);
      void persistConfigField(
        host,
        "trans_default_view",
        next,
        viewStatus,
        () => viewSeg.setActive(curView)
      );
    },
    isZh ? "默认翻译视图" : "Default translation view",
    "v21-trans-default-view"
  );

  // trans_target_lang
  const langRow = createRow(trSec, {
    label: isZh ? "目标翻译语言" : "Target language",
    desc: isZh
      ? "对应 trans_target_lang，支持常用语言或自定义 ISO 代码。"
      : "Maps to trans_target_lang (preset or custom ISO code).",
    field: "trans_target_lang",
  });
  const curLang = readStringSetting(s, "trans_target_lang", "zh");
  const langSelect = el(langRow.ctrl, "select", {
    cls: "pf-set-select",
    attr: { "data-pf-testid": "v21-trans-target-lang-select" },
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
    cls: "pf-set-input is-mono",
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
    void persistConfigField(host, "trans_target_lang", v, langStatus);
  });

  // trans API key via OS keyring (auth set trans)
  renderKeyringSecretRow(trSec, host, {
    kind: "trans",
    label: isZh ? "翻译服务 API 密钥" : "Translation API Key",
    desc: isZh
      ? "仅保存至系统密钥链（auth set trans），供 paperforge-trans 读取。"
      : "Stored in OS keyring (auth set trans) for paperforge-trans.",
    configuredFlag: "_trans_configured",
    placeholderUnset: "sk-...",
    testIdPrefix: "v21-trans-key",
  });

  // ── Section 3: Existing Appearance Controls (theme / density / glass / motion) ──
  const appDisc = el(panel, "details", {
    cls: "pf-set-disclosure",
    attr: { open: "true", "data-pf-testid": "v21-appearance-disclosure" },
  });
  el(appDisc, "summary", {
    text: isZh
      ? "界面主题、密度与 Liquid Glass"
      : "Theme, density & Liquid Glass",
  });
  const appBody = el(appDisc, "div", { cls: "pf-set-disclosure-body" });
  host.renderAppearanceBody(appBody);
}

/** Tab 5: 抓取 (`fetch`) — Chrome-ONLY Paperforge-fetch settings (NO Web Viewer!). */
export function renderV21FetchTab(
  containerEl: HTMLElement,
  host: V21SettingsHost
): void {
  const isZh = host.isZh;
  const s = host.settings;
  const panel = el(containerEl, "div", {
    cls: "pf-set-panel",
    attr: { "data-pf-testid": "v21-panel-fetch" },
  });

  const sec = createSection(
    panel,
    isZh
      ? "Chrome 文献抓取 (Paperforge-fetch)"
      : "Chrome Paper Fetching (Paperforge-fetch)",
    "v21-fetch-section"
  );

  const stRow = createRow(sec, {
    label: isZh ? "伴生组件与 Chrome 会话" : "Companion & Chrome session",
    desc: isZh
      ? "复用独立 Chrome 机构会话与 Cookie；不包含 Obsidian Web Viewer。"
      : "Reuses isolated Chrome institutional session; no Obsidian Web Viewer.",
    testId: "v21-fetch-status-row",
  });
  const stSlot = el(stRow.ctrl, "span", {
    cls: "pf-set-inline-status",
    attr: { "data-pf-testid": "v21-fetch-companion-status" },
  });
  setInlineStatus(stSlot, "idle", isZh ? "检测中…" : "Checking…");
  void safeRpcJson<CompanionStatusSnapshot>(
    host.getClient(),
    "native.fetch.status"
  ).then((st) => {
    if (!stSlot.isConnected) return;
    if (!st?.available) {
      setInlineStatus(stSlot, "idle", isZh ? "未安装" : "Not installed");
    } else if (st.chrome_session_ready) {
      setInlineStatus(
        stSlot,
        "ok",
        isZh ? "已就绪 · Chrome 会话就绪" : "Ready · Chrome session"
      );
    } else {
      setInlineStatus(
        stSlot,
        "warn",
        isZh ? "组件就绪 · 待登录 Chrome" : "Ready · Chrome login needed"
      );
    }
  });

  // fetch_default_collection
  const colRow = createRow(sec, {
    label: isZh ? "默认写回 Zotero 集合" : "Default Zotero collection",
    desc: isZh
      ? "对应 fetch_default_collection；留空时使用 Inbox 或当前活跃集合。"
      : "Maps to fetch_default_collection; blank uses active domain or Inbox.",
    field: "fetch_default_collection",
  });
  const colSelect = el(colRow.ctrl, "select", {
    cls: "pf-set-select",
    attr: { "data-pf-testid": "v21-fetch-default-collection-select" },
  }) as HTMLSelectElement;
  const colStatus = el(colRow.ctrl, "span", { cls: "pf-set-inline-status" });
  const curCol = readStringSetting(s, "fetch_default_collection", "");

  const fillCollections = (items: V21ZoteroCollectionItem[]) => {
    colSelect.textContent = "";
    const autoOpt = el(colSelect, "option", {
      text: isZh ? "自动（PaperForge Inbox）" : "Auto (PaperForge Inbox)",
    });
    autoOpt.value = "";
    let seenCur = curCol === "";
    for (const c of items) {
      const opt = el(colSelect, "option", { text: c.name });
      opt.value = c.key;
      if (c.key === curCol || c.name === curCol) {
        opt.selected = true;
        seenCur = true;
      }
    }
    if (!seenCur && curCol) {
      const fallback = el(colSelect, "option", { text: curCol });
      fallback.value = curCol;
      fallback.selected = true;
    }
    if (curCol === "") colSelect.value = "";
  };
  fillCollections(host.getCachedCollections());

  const cli = host.getClient();
  if (cli && typeof cli.nativeZoteroCollections === "function") {
    void cli
      .nativeZoteroCollections(s.zotero_data_dir || undefined)
      .then((res) => {
        if (!colSelect.isConnected || !res?.collections?.length) return;
        fillCollections(
          res.collections.map((c) => ({
            key: String((c as { key?: string; name?: string }).key || c.name),
            name: String(c.name),
          }))
        );
      })
      .catch(() => undefined);
  }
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

  // fetch_unpaywall_email
  const emailRow = createRow(sec, {
    label: isZh ? "Unpaywall 联系邮箱" : "Unpaywall email",
    desc: isZh
      ? "对应 fetch_unpaywall_email（UNPAYWALL_EMAIL），用于开放获取解析。"
      : "Maps to fetch_unpaywall_email (UNPAYWALL_EMAIL) for OA lookup.",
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
      applyReactionToSlot(emailStatus, {
        code: "config.invalid",
        stage: "save",
        hasInlineSlot: true,
        rawMessage: isZh
          ? "请输入有效的邮箱地址"
          : "Enter a valid email address",
      });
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
  });
}

/** Tab 6: 内核与存储 (`kernel_storage`) — Vault dirs, Agent/MCP, Storage compaction & Explorer. */
export function renderV21KernelStorageTab(
  containerEl: HTMLElement,
  host: V21SettingsHost
): void {
  const isZh = host.isZh;
  const s = host.settings;
  const panel = el(containerEl, "div", {
    cls: "pf-set-panel",
    attr: { "data-pf-testid": "v21-panel-kernel-storage" },
  });

  // ── Vault directories ──
  const dirSec = createSection(
    panel,
    isZh ? "Vault 目录结构" : "Vault Directories",
    "v21-vault-dirs-section"
  );
  for (const [key, labelZh, labelEn, fallback] of [
    [
      "system_dir",
      "系统目录 (system_dir)",
      "System directory (system_dir)",
      ".paperforge",
    ],
    [
      "resources_dir",
      "资源目录 (resources_dir)",
      "Resources directory (resources_dir)",
      "Resources",
    ],
    [
      "literature_dir",
      "文献目录 (literature_dir)",
      "Literature directory (literature_dir)",
      "Literature",
    ],
    ["base_dir", "Base 目录 (base_dir)", "Base directory (base_dir)", "Bases"],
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

  // ── Agent / MCP ──
  const agSec = createSection(
    panel,
    isZh ? "AI Agent 与 MCP" : "AI Agent & MCP",
    "v21-agent-section"
  );
  const agRow = createRow(agSec, {
    label: isZh ? "默认 Agent 平台" : "Agent platform",
    desc: isZh
      ? "选择 MCP 与 Skills 自动部署的目标工具。"
      : "Target client for MCP registration and Skill deployment.",
    field: "agent_platform",
  });
  const agSelect = el(agRow.ctrl, "select", {
    cls: "pf-set-select",
    attr: { "data-pf-testid": "v21-agent-platform-select" },
  }) as HTMLSelectElement;
  const choices = host.getAgentPlatformChoices();
  for (const id of choices) {
    const opt = el(agSelect, "option", { text: AGENT_LABELS[id] || id });
    opt.value = id;
    opt.selected = (s.agent_platform || "opencode") === id;
  }
  const agStatus = el(agRow.ctrl, "span", { cls: "pf-set-inline-status" });
  const presence = host.getAgentPresenceLabel();
  setInlineStatus(agStatus, presence.tone, presence.label);
  agSelect.addEventListener("change", () => {
    const prev = s.agent_platform || "opencode";
    void persistConfigField(
      host,
      "agent_platform",
      agSelect.value,
      agStatus,
      () => {
        agSelect.value = prev;
      }
    );
  });

  const mcpRow = createRow(agSec, {
    label: isZh ? "MCP 服务注册" : "MCP server registration",
    desc: isZh
      ? "一键为当前 Agent 平台写入或更新 PaperForge MCP 配置。"
      : "Write or refresh PaperForge MCP configuration for the selected agent.",
  });
  const mcpStatus = el(mcpRow.ctrl, "span", { cls: "pf-set-inline-status" });
  const mcpBtn = el(mcpRow.ctrl, "button", {
    cls: "pf-set-btn",
    text: isZh ? "安装 / 检查 MCP" : "Install / Check MCP",
    attr: { type: "button", "data-pf-testid": "v21-mcp-install-btn" },
  }) as HTMLButtonElement;
  mcpBtn.addEventListener("click", () => {
    const cli = host.getClient();
    if (!cli || typeof cli.mcpInstall !== "function") {
      setInlineStatus(mcpStatus, "warn", isZh ? "接口暂不可用" : "Unavailable");
      return;
    }
    mcpBtn.disabled = true;
    setInlineStatus(mcpStatus, "idle", isZh ? "配置中…" : "Installing…");
    void cli
      .mcpInstall(agSelect.value || "opencode")
      .then(() => {
        setInlineStatus(
          mcpStatus,
          "ok",
          isZh ? "MCP 已就绪" : "MCP configured"
        );
      })
      .catch((err) => {
        applyReactionToSlot(mcpStatus, {
          stage: "general",
          hasInlineSlot: true,
          rawMessage: err,
        });
      })
      .finally(() => {
        mcpBtn.disabled = false;
      });
  });

  // ── Storage compaction + Explorer ──
  const stSec = createSection(
    panel,
    isZh ? "存储与维护" : "Storage & Maintenance",
    "v21-storage-section"
  );
  const compactRow = createRow(stSec, {
    label: isZh ? "数据库与缓存压缩" : "Compact storage & database",
    desc: isZh
      ? "回收 SQLite 空闲页并清理无引用临时文件（不影响笔记与批注）。"
      : "Reclaim SQLite free pages and orphan temp files safely.",
  });
  const compactStatus = el(compactRow.ctrl, "span", {
    cls: "pf-set-inline-status",
  });
  const compactBtn = el(compactRow.ctrl, "button", {
    cls: "pf-set-btn",
    text: isZh ? "立即压缩" : "Compact now",
    attr: { type: "button", "data-pf-testid": "v21-storage-compact-btn" },
  }) as HTMLButtonElement;
  compactBtn.addEventListener("click", () => {
    const cli = host.getClient();
    if (!cli || typeof cli.storageCompact !== "function") {
      setInlineStatus(
        compactStatus,
        "warn",
        isZh ? "接口暂不可用" : "Unavailable"
      );
      return;
    }
    compactBtn.disabled = true;
    setInlineStatus(compactStatus, "idle", isZh ? "压缩中…" : "Compacting…");
    void cli
      .storageCompact(true)
      .then((res) => {
        const freed =
          typeof res?.reclaimed_bytes === "number"
            ? res.reclaimed_bytes
            : typeof res?.freed_bytes === "number"
              ? res.freed_bytes
              : null;
        const msg =
          freed && freed > 0
            ? isZh
              ? `已回收 ${(freed / (1024 * 1024)).toFixed(1)} MB`
              : `Reclaimed ${(freed / (1024 * 1024)).toFixed(1)} MB`
            : isZh
              ? "已完成压缩"
              : "Compacted";
        setInlineStatus(compactStatus, "ok", msg);
      })
      .catch((err) => {
        applyReactionToSlot(compactStatus, {
          stage: "general",
          hasInlineSlot: true,
          rawMessage: err,
        });
      })
      .finally(() => {
        compactBtn.disabled = false;
      });
  });

  const explorerDisc = el(stSec, "details", {
    cls: "pf-set-disclosure",
    attr: { open: "true", "data-pf-testid": "v21-storage-explorer-disclosure" },
  });
  el(explorerDisc, "summary", {
    text: isZh ? "空间浏览器与回收站" : "Storage explorer & trash",
  });
  const explorerBody = el(explorerDisc, "div", {
    cls: "pf-set-disclosure-body",
  });
  host.renderStorageBody(explorerBody);

  // ── Version / Upgrade / Diagnostic ──
  const verSec = createSection(
    panel,
    isZh ? "版本与诊断" : "Version & Diagnostics"
  );
  const verRow = createRow(verSec, {
    label: `PaperForge v${host.version}`,
    desc: isZh
      ? "导出脱敏诊断信息用于排查问题（不包含 API Key）。"
      : "Copy a redacted diagnostic snapshot (never includes API keys).",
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
