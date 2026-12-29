/**
 * PaperForge shared UI primitives (#85).
 *
 * Shallow, concrete DOM helpers matching paperforge/plugin/DESIGN.md.
 * All functions use Obsidian's createEl pattern and theme variables.
 * No framework, no global store, no generic component library.
 */

import {
  CAPABILITY_MODULES,
  type ActionPrimary,
  type CapabilityModule,
  type UserState,
  type ProbeEnvelope,
  type MaintenanceItem,
} from "./constants";
import { traceConsoleError } from "./client/trace";
import { setPfIcon } from "./views/icons";

// ██████████████████████████████████████████████████████████████████████
// 1. Status Badge — 6 user-state variants (DESIGN.md §5)
// ██████████████████████████████████████████████████████████████████████

const BADGE_CLASS: Record<UserState, string> = {
  checking: "pf-badge pf-badge--checking",
  ready: "pf-badge pf-badge--ready",
  not_enabled: "pf-badge pf-badge--not-enabled",
  setup_required: "pf-badge pf-badge--setup-required",
  action_required: "pf-badge pf-badge--action-required",
  detection_failed: "pf-badge pf-badge--detection-failed",
};

const BADGE_LABEL_DEFAULT: Record<UserState, string> = {
  checking: "Checking",
  ready: "Ready",
  not_enabled: "Not Enabled",
  setup_required: "Setup Required",
  action_required: "Action Required",
  detection_failed: "Detection Failed",
};

/** Render a six-state badge on the given parent element. */
export function renderStatusBadge(
  parent: HTMLElement,
  state: UserState,
  label?: string
): HTMLElement {
  const el = parent.createEl("span", {
    cls: BADGE_CLASS[state],
    text: label ?? BADGE_LABEL_DEFAULT[state],
    attr: { role: "status" },
  });
  return el;
}

// ██████████████████████████████████████████████████████████████████████
// 2. Activity Row — separate from Module Status (DESIGN.md §5)
// ██████████████████████████████████████████████████████████████████████

export interface ActivityRowConfig {
  label: string;
  /** Bounded progress: {current, total}. Omit for indeterminate (spinner). */
  progress?: { current: number; total: number } | null;
  scope?: string | null;
  stopLabel?: string;
  onStop?: () => void;
}

/** Render an activity row with optional progress bar and stop button. */
export function renderActivityRow(
  parent: HTMLElement,
  config: ActivityRowConfig
): HTMLElement {
  const row = parent.createEl("div", { cls: "pf-activity-row" });

  const label = row.createEl("span", {
    cls: "pf-activity-label",
    text: config.label,
  });

  if (config.progress && config.progress.total > 0) {
    const bar = row.createEl("div", { cls: "pf-activity-bar" });
    const pct = Math.round(
      (config.progress.current / config.progress.total) * 100
    );
    bar.createEl("div", {
      cls: "pf-activity-bar-fill",
      attr: {
        style: `width: ${pct}%`,
        role: "progressbar",
        "aria-valuenow": String(config.progress.current),
        "aria-valuemin": "1",
        "aria-valuemax": String(config.progress.total),
      },
    });
    row.createEl("span", {
      cls: "pf-activity-count",
      text: `${config.progress.current}/${config.progress.total}`,
    });
  } else {
    // Indeterminate spinner
    const spinner = row.createEl("span", { cls: "pf-activity-spinner" });
    spinner.setAttr("aria-label", "In progress");
  }

  if (config.scope) {
    row.createEl("span", {
      cls: "pf-activity-scope",
      text: config.scope,
    });
  }

  if (config.stopLabel && config.onStop) {
    const stop = row.createEl("button", {
      cls: "pf-activity-stop",
      text: config.stopLabel,
    });
    stop.addEventListener("click", config.onStop);
    stop.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        config.onStop?.();
      }
    });
  }

  return row;
}

// ██████████████████████████████████████████████████████████████████████
// 3. Action Button — state-aware primary action (DESIGN.md §5)
// ██████████████████████████████████████████████████████████████████████

export interface ActionButtonConfig {
  label: string;
  disabled?: boolean;
  loading?: boolean;
  variant?: "primary" | "secondary" | "ghost";
  onClick: () => void;
}

/** Render a state-aware action button. */
export function renderActionButton(
  parent: HTMLElement,
  config: ActionButtonConfig
): HTMLElement {
  const variant = config.variant ?? "primary";
  const variantCls =
    variant === "secondary"
      ? " pf-action-btn--secondary"
      : variant === "ghost"
        ? " pf-action-btn--ghost"
        : "";
  const btn = parent.createEl("button", {
    cls: `pf-action-btn${variantCls}`,
    text: config.loading ? "…" : config.label,
  });
  if (config.loading) {
    btn.setAttr("disabled", "true");
    btn.classList.add("pf-action-btn--loading");
  } else if (config.disabled) {
    btn.setAttr("disabled", "true");
    btn.classList.add("pf-action-btn--disabled");
  }
  // Always attach click handler — button may be enabled later by BBT detect
  btn.addEventListener("click", config.onClick);
  btn.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      config.onClick();
    }
  });
  return btn;
}

// ██████████████████████████████████████████████████████████████████████
// 4. Disclosure — collapsible section (DESIGN.md §5)
// ██████████████████████████████████████████████████████████████████████

export interface DisclosureConfig {
  title: string;
  initiallyOpen?: boolean;
  /** Content builder called with the body element. */
  renderBody: (body: HTMLElement) => void;
}

/** Render a collapsible disclosure section. */
export function renderDisclosure(
  parent: HTMLElement,
  config: DisclosureConfig
): HTMLElement {
  const container = parent.createEl("div", { cls: "pf-disclosure" });

  const header = container.createEl("button", {
    cls: "pf-disclosure-header",
    attr: {
      "aria-expanded": String(config.initiallyOpen ?? false),
      type: "button",
    },
  });
  const icon = header.createEl("span", { cls: "pf-disclosure-icon" });
  if (config.initiallyOpen) icon.classList.add("is-open");
  setPfIcon(icon, "chevron-right", 14);
  header.createEl("span", {
    cls: "pf-disclosure-title",
    text: config.title,
  });

  const body = container.createEl("div", {
    cls: `pf-disclosure-body${config.initiallyOpen ? " pf-disclosure-body--open" : ""}`,
  });
  config.renderBody(body);

  header.addEventListener("click", () => {
    const isOpen = header.getAttribute("aria-expanded") === "true";
    const nextOpen = !isOpen;
    header.setAttribute("aria-expanded", String(nextOpen));
    body.classList.toggle("pf-disclosure-body--open", nextOpen);
    icon.classList.toggle("is-open", nextOpen);
  });

  return container;
}

// ██████████████████████████████████████████████████████████████████████
// 5. Error Anatomy — User-visible Problem (DESIGN.md §5, PRD §5)
// ██████████████████████████████████████████████████████████████████████

export interface ErrorAnatomyConfig {
  whatHappened: string;
  impact: string;
  nextStep: string;
  reasonCode?: string;
  onCopyDiagnostic?: () => void;
  /** Override default labels (for i18n). */
  impactLabel?: string;
  nextLabel?: string;
  copyLabel?: string;
}

/** Render a structured user-visible problem. */
export function renderErrorAnatomy(
  parent: HTMLElement,
  config: ErrorAnatomyConfig
): HTMLElement {
  const container = parent.createEl("div", { cls: "pf-error-anatomy" });

  container.createEl("div", {
    cls: "pf-error-title",
    text: config.whatHappened,
  });

  const impact = container.createEl("div", { cls: "pf-error-impact" });
  impact.createEl("span", {
    cls: "pf-error-impact-label",
    text: (config.impactLabel || "Impact:") + " ",
  });
  impact.createEl("span", { text: config.impact });

  if (config.reasonCode) {
    container.createEl("div", {
      cls: "pf-error-code",
      text: config.reasonCode,
    });
  }

  const next = container.createEl("div", { cls: "pf-error-next" });
  next.createEl("span", {
    cls: "pf-error-next-label",
    text: (config.nextLabel || "Next:") + " ",
  });
  next.createEl("span", { text: config.nextStep });

  if (config.onCopyDiagnostic) {
    const btn = container.createEl("button", {
      cls: "pf-error-copy-diagnostic",
      text: config.copyLabel || "Copy Diagnostic Information",
    });
    btn.addEventListener("click", config.onCopyDiagnostic);
  }

  return container;
}

// ██████████████████████████████████████████████████████████████████████
// 6. Configuration Summary (DESIGN.md §5)
// ██████████████████████████████████████████████████████████████████████

export interface ConfigSummaryItem {
  label: string;
  value: string;
  /** If true, value is a credential; render "Configured"/"Not configured". */
  isCredential?: boolean;
}

export interface ConfigSummaryConfig {
  items: ConfigSummaryItem[];
  onChangeLabel: string;
  onChange: () => void;
  configuredLabel?: string;
  notConfiguredLabel?: string;
}

/** Render a read-only configuration summary with a Change action. */
export function renderConfigurationSummary(
  parent: HTMLElement,
  config: ConfigSummaryConfig
): HTMLElement {
  const container = parent.createEl("div", { cls: "pf-config-summary" });

  for (const item of config.items) {
    const row = container.createEl("div", { cls: "pf-config-row" });
    row.createEl("span", {
      cls: "pf-config-label",
      text: item.label,
    });
    const displayValue = item.isCredential
      ? item.value
        ? config.configuredLabel || "Configured"
        : config.notConfiguredLabel || "Not configured"
      : item.value;
    row.createEl("span", {
      cls: `pf-config-value${item.isCredential ? (item.value ? " pf-config-value--ok" : " pf-config-value--muted") : ""}`,
      text: displayValue,
    });
  }

  const changeBtn = container.createEl("button", {
    cls: "pf-config-change-btn",
    text: config.onChangeLabel,
  });
  changeBtn.addEventListener("click", config.onChange);

  return container;
}

// ██████████████████████████████████████████████████████████████████████
// 7. Impact Confirmation (DESIGN.md §5, PRD §6)
// ██████████████████████████████████████████████████████████████████████

export interface ImpactConfirmationConfig {
  affectedScope: string;
  scopeCount: number;
  replacedOutputs: string[];
  preservedData: string[];
  interruptible: boolean;
  confirmLabel: string;
  cancelLabel: string;
  replacedLabel?: string;
  preservedLabel?: string;
  uninterruptibleLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/** Render an impact confirmation panel. */
export function renderImpactConfirmation(
  parent: HTMLElement,
  config: ImpactConfirmationConfig
): HTMLElement {
  const container = parent.createEl("div", {
    cls: "pf-impact-confirm",
    attr: { role: "alertdialog", "aria-modal": "true" },
  });

  container.createEl("div", {
    cls: "pf-impact-confirm-title",
    text: `${config.confirmLabel} ${config.affectedScope}`,
  });

  if (config.replacedOutputs.length > 0) {
    const section = container.createEl("div", { cls: "pf-impact-section" });
    section.createEl("div", {
      cls: "pf-impact-label",
      text: config.replacedLabel || "Will be replaced:",
    });
    for (const item of config.replacedOutputs) {
      section.createEl("div", { cls: "pf-impact-item", text: item });
    }
  }

  if (config.preservedData.length > 0) {
    const section = container.createEl("div", { cls: "pf-impact-section" });
    section.createEl("div", {
      cls: "pf-impact-label",
      text: config.preservedLabel || "Will be preserved:",
    });
    for (const item of config.preservedData) {
      section.createEl("div", { cls: "pf-impact-item", text: item });
    }
  }

  if (!config.interruptible) {
    container.createEl("div", {
      cls: "pf-impact-interruptible",
      text:
        config.uninterruptibleLabel ||
        "This action cannot be stopped once started.",
    });
  }

  const actions = container.createEl("div", { cls: "pf-impact-actions" });
  const cancel = actions.createEl("button", {
    cls: "pf-impact-cancel",
    text: config.cancelLabel,
  });
  cancel.addEventListener("click", config.onCancel);
  const confirm = actions.createEl("button", {
    cls: "pf-impact-confirm-btn",
    text: config.confirmLabel,
  });
  confirm.addEventListener("click", config.onConfirm);

  return container;
}

// ██████████████████████████████████████████████████████████████████████
// 8. Support Diagnostic builder (PRD §5)
// ██████████████████████████████████████████████████████████████████████

export interface DiagnosticInput {
  pluginVersion: string;
  backendVersion?: string;
  modules: Array<{
    module: string;
    userState: UserState;
    lastSuccessAt?: string | null;
    reasonCode?: string;
    actionId?: string;
  }>;
  /** Environment location class only; public reports never include paths. */
  environment?: {
    managedRuntime?: string | null;
    runtimeVersion?: string | null;
    pythonSetting?: string | null;
  };
  /** #257: last classified install failure (category + timestamp only — never raw text). */
  lastSetupFailure?: { category: string; at: string } | null;
}

/**
 * Public, clipboard-safe support report. Only `buildSupportDiagnostic` can
 * mint it: `copySupportDiagnostic` accepts nothing else, so arbitrary
 * strings (probe reason text, stage logs, vault paths) cannot reach the
 * clipboard by accident. Raw free text is omitted at the type level rather
 * than scrubbed by regex; `redactDiagnostic` remains as defense in depth.
 */
declare const publicReportBrand: unique symbol;
export type PublicSupportReport = string & {
  readonly [publicReportBrand]: true;
};

/** Build a privacy-safe Support Diagnostic text block. */
/**
 * Strip machine-identifying values and credentials from a copyable report.
 *
 * The Support Diagnostic is pasted into public issues, so a path or a key that
 * survives here is published. Known absolute roots are removed verbatim (paths
 * may contain spaces), then leftovers by shape; useful facts — reason codes,
 * action IDs, timestamps — are untouched.
 */
export function redactDiagnostic(
  text: string,
  knownRoots: readonly string[] = []
): string {
  let out = text;
  // Only absolute roots are scrubbed verbatim (they may contain spaces).
  const roots = [...knownRoots]
    .map((root) => root.trim())
    .filter((root) => root.length > 2 && /^(?:[A-Za-z]:[\\/]|\/)/.test(root))
    .sort((a, b) => b.length - a.length);
  for (const root of roots) {
    out = out.split(root).join("<path>");
  }
  out = out
    // Windows absolute path (stops at whitespace, a quote, or a delimiter; excludes URL schemes like https://).
    .replace(/(?<![A-Za-z])[A-Za-z]:(?:\\|\/(?!\/))[^\s"'<>|,;]*/g, "<path>")
    // POSIX absolute path in the directories a machine profile lives under.
    .replace(
      /(?<![\w:])\/(?:Users|home|root|var|tmp|opt|mnt|Volumes)\/[^\s"'<>|,;]*/g,
      "<path>"
    )
    // Provider keys and bearer tokens.
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "<redacted-key>")
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{16,}/g, "<redacted-key>")
    .replace(/\bAIza[A-Za-z0-9_-]{20,}/g, "<redacted-key>")
    .replace(
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?/g,
      "<redacted-token>"
    )
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 <redacted>")
    // key=value / key: value secrets in query strings and inline diagnostics.
    .replace(
      /\b(token|api[_-]?key|secret|password|authorization)\s*([=:])\s*([^\s&"']+)/gi,
      "$1$2<redacted>"
    );
  return out;
}

/**
 * Value allowlists for the public report. `DiagnosticInput` selects the
 * FIELDS; these guards validate every VALUE, because a selected field can
 * still carry a smuggled title, filename, path, or credential at runtime.
 * Anything outside the list is withheld, never echoed.
 */
const USER_STATES: readonly UserState[] = [
  "checking",
  "ready",
  "not_enabled",
  "setup_required",
  "action_required",
  "detection_failed",
];

/** Reason/action namespaces the Probe and plugin actually emit. */
const ID_NAMESPACES: readonly string[] = [
  ...CAPABILITY_MODULES,
  "embed",
  "foundation",
];

const CODE_PART_RE = /^[a-z][a-z0-9_]*$/;

/** Classifier outputs from `classifySetupFailure` — the only categories. */
const SETUP_CATEGORIES: readonly string[] = [
  "python_missing",
  "import_failed",
  "timeout",
  "no_python",
  "vectors_not_built",
  "vectors_corrupted",
  "model_changed",
  "backend_unavailable",
  "internal_error",
  "unknown",
  "disk_full",
  "process_busy",
  "permission_denied",
  "artifact_unavailable",
  "wheel_unavailable",
  "install_interrupted",
  "network",
  "version_mismatch",
];

/** Numeric major.minor.patch plus PEP440-ish suffixes (`2.0.0rc6`). */
const VERSION_RE = /^\d+\.\d+\.\d+[A-Za-z0-9.+-]*$/;
/** Strict ISO-8601 timestamps the plugin mints (`Date.toISOString`). */
const ISO_STAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?$/;
/** Fixed placeholders the plugin itself emits for paths. */
const PATH_PLACEHOLDERS: readonly string[] = [
  "(outside home)",
  "(not published)",
  "(auto)",
  "(unknown)",
  "(inside home)",
];

function sanitizeModule(value: string): CapabilityModule | undefined {
  const v = value.trim();
  return (CAPABILITY_MODULES as readonly string[]).includes(v)
    ? (v as CapabilityModule)
    : undefined;
}

function sanitizeUserState(value: UserState): UserState | undefined {
  return USER_STATES.includes(value) ? value : undefined;
}

/** `namespace.code(.code)*` with a known namespace and safe parts. */
function sanitizeDottedId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const v = value.trim();
  if (!v || v.length > 128) return undefined;
  const parts = v.split(".");
  if (parts.length < 2) return undefined;
  const [ns, ...rest] = parts;
  if (!ns || !ID_NAMESPACES.includes(ns)) return undefined;
  if (!rest.every((p) => CODE_PART_RE.test(p))) return undefined;
  return `${ns}.${rest.join(".")}`;
}

function sanitizeVersion(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const v = value.trim();
  return v.length > 0 && v.length <= 64 && VERSION_RE.test(v) ? v : undefined;
}

/** Valid ISO timestamp only — length alone cannot exclude titles. */
function sanitizeStamp(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const v = value.trim();
  if (!v || v.length > 64 || !ISO_STAMP_RE.test(v)) return undefined;
  return Number.isNaN(Date.parse(v)) ? undefined : v;
}

function sanitizeCategory(value: string): string | undefined {
  const v = value.trim();
  return SETUP_CATEGORIES.includes(v) ? v : undefined;
}

/** Fixed summary label only; no arbitrary path is returned. */
function sanitizePathSummary(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const v = value.trim();
  return PATH_PLACEHOLDERS.includes(v) ? v : fallback;
}

export function buildSupportDiagnostic(
  input: DiagnosticInput
): PublicSupportReport {
  const lines: string[] = [];
  lines.push("=== PaperForge Support Diagnostic ===");
  lines.push(`Time: ${new Date().toISOString()}`);
  lines.push(`Plugin: ${sanitizeVersion(input.pluginVersion) ?? "(unknown)"}`);
  const backend = sanitizeVersion(input.backendVersion);
  if (backend) {
    lines.push(`Backend: ${backend}`);
  }

  if (input.environment) {
    lines.push("");
    lines.push("--- Environment ---");
    lines.push(
      `managed-runtime: ${sanitizePathSummary(input.environment.managedRuntime, "(not published)")}`
    );
    lines.push(
      `runtime-version: ${sanitizeVersion(input.environment.runtimeVersion) ?? "(unknown)"}`
    );
    lines.push(
      `python-setting: ${sanitizePathSummary(input.environment.pythonSetting, "(auto)")}`
    );
  }

  if (input.lastSetupFailure) {
    lines.push("");
    lines.push("--- Last Install Failure ---");
    lines.push(
      `category: ${sanitizeCategory(input.lastSetupFailure.category) ?? "(withheld)"}`
    );
    const at = sanitizeStamp(input.lastSetupFailure.at);
    if (at) lines.push(`at: ${at}`);
  }

  lines.push("");
  lines.push("--- Module Status ---");
  for (const mod of input.modules) {
    const name = sanitizeModule(mod.module);
    if (!name) continue;
    lines.push(`${name}: ${sanitizeUserState(mod.userState) ?? "(withheld)"}`);
    const reasonCode = sanitizeDottedId(mod.reasonCode);
    if (reasonCode) lines.push(`  reason: ${reasonCode}`);
    const actionId = sanitizeDottedId(mod.actionId);
    if (actionId) lines.push(`  action: ${actionId}`);
    const lastSuccess = sanitizeStamp(mod.lastSuccessAt);
    if (lastSuccess) lines.push(`  last-success: ${lastSuccess}`);
  }

  lines.push("");
  lines.push("=== End ===");
  return redactDiagnostic(lines.join("\n"), []) as PublicSupportReport;
}

/** Copy Support Diagnostic to clipboard and announce. */
export function copySupportDiagnostic(
  diagnostic: PublicSupportReport,
  onSuccess?: () => void,
  onFailure?: (text: PublicSupportReport) => void
): void {
  const fail = () => {
    // Ownership: local clipboard write with no client terminal — one
    // fixed diagnostic, never the Error payload.
    traceConsoleError({
      op: "diagnostic.copy",
      stage: "local",
      code: "backend_error",
      exitCode: null,
    });
    onFailure?.(diagnostic);
  };
  let pending: Promise<void> | undefined;
  try {
    pending = navigator.clipboard?.writeText(diagnostic);
  } catch {
    fail();
    return;
  }
  if (pending === undefined) {
    fail();
    return;
  }
  pending
    .then(() => {
      onSuccess?.();
    })
    .catch(fail);
}

// ██████████████████████████████████████████████████████████████████████
// 9. Refresh + Last Known Status helpers
// ██████████████████████████████████████████████████████████████████████

export interface LastKnownState {
  /** The last successful ProbeEnvelope for this module. */
  envelope: ProbeEnvelope;
  /** ISO timestamp of when it was captured. */
  capturedAt: string;
}

/**
 * Capture a successful envelope as Last Known State.
 * Returns the input with a captured_at timestamp (stored in user_impact
 * won't persist across calls — caller must store externally).
 */
export function captureLastKnown(envelope: ProbeEnvelope): LastKnownState {
  return {
    envelope,
    capturedAt: new Date().toISOString(),
  };
}

/** Check if a new envelope should replace Last Known (only on Ready or better). */
export function shouldUpdateLastKnown(
  current: ProbeEnvelope | null | undefined,
  candidate: ProbeEnvelope
): boolean {
  if (!current) return true;
  // Ready always updates
  if (candidate.user_state === "ready") return true;
  // Detection Failed never replaces a successful last known
  if (candidate.user_state === "detection_failed") return false;
  // If current is ready and candidate isn't, keep current
  if (current.user_state === "ready") return false;
  return true;
}

/**
 * Collect diagnostic data from capability state for Support Diagnostic.
 * Allowlist only: module, user state, reason code, action ID, last-known
 * timestamp. Probe reason text (titles, filenames, paths, secrets) never
 * enters the public report.
 */
export function collectDiagnosticModules(
  capabilityState: Record<string, ProbeEnvelope>,
  lastKnown: Map<string, LastKnownState>
): DiagnosticInput["modules"] {
  const modules: DiagnosticInput["modules"] = [];
  for (const [mod, env] of Object.entries(capabilityState)) {
    // Unknown module keys (typos, spoofed state) never enter the report.
    if (!(CAPABILITY_MODULES as readonly string[]).includes(mod)) continue;
    const lk = lastKnown.get(mod);
    modules.push({
      module: mod,
      userState: env.user_state,
      lastSuccessAt: lk?.capturedAt ?? null,
      reasonCode: env.reason?.code,
      actionId: env.action?.primary?.action_id,
    });
  }
  return modules;
}
