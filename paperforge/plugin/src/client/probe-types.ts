/**
 * Probe / capability wire DTOs (schema-v2, #84).
 *
 * Ticket 07 follow-up (frontend interface completion): these are CLIENT-layer
 * wire types, not Obsidian-plugin constants. The client owns them so any
 * host (Obsidian today, other thin clients later) can consume the same
 * contract; `constants.ts` re-exports them for plugin-internal imports.
 */

export type CapabilityState =
  | "unknown"
  | "unavailable"
  | "missing_input"
  | "needs_action"
  | "limited"
  | "ready";
export type ActivityState = "idle" | "running";
export type Severity = "unknown" | "ok" | "warning" | "error";

export type UserState =
  | "checking"
  | "ready"
  | "not_enabled"
  | "setup_required"
  | "action_required"
  | "detection_failed";

export type CapabilityKind = "required" | "optional";
export type SafetyClass = "safe" | "destructive" | "irreversible";

export interface ActionPrimary {
  action_id: string;
  verb: string;
  label: string;
  availability: string;
  safety_class: SafetyClass;
  preservation_facts: string[];
  replacement_facts: string[];
  interruptible: boolean;
  confirmation_required: boolean;
  confirmation_prompt: string | null;
  // T8 (#169): `command` DELETED — no backend command strings.
  scope: string;
  scope_count: number;
  execution_mode?: "result" | "stream";
}

export interface ProbeReason {
  code: string;
  text: string;
}

export interface ProbeAction {
  primary: ActionPrimary | null;
}

export interface ProbeNotice {
  level: string;
  message: string;
}

export interface ProbeActivityProgress {
  current: number;
  total: number;
}

export interface MaintenanceItem {
  module: string;
  capability_state: CapabilityState;
  severity: Severity;
  activity_state: ActivityState;
  activity_label: string | null;
  activity_progress: ProbeActivityProgress | null;
  reason_code: string;
  reason_text: string;
  action: ActionPrimary | null;
  /* #84: optional user-facing fields on maintenance items */
  user_state?: UserState;
  user_impact?: string | null;
  maintenance_eligible?: boolean;
}

export interface ProbeEnvelope {
  schema_version: number;
  module: string;
  capability_state: CapabilityState;
  activity_state: ActivityState;
  activity_label: string | null;
  activity_progress: ProbeActivityProgress | null;
  severity: Severity;
  reason: ProbeReason;
  action: ProbeAction;
  notices: ProbeNotice[];
  /* #84: user-facing presentation fields */
  user_state: UserState;
  capability_kind: CapabilityKind;
  maintenance_eligible: boolean;
  user_visible_failure: boolean;
  user_impact: string | null;
  updated_at: string;
  ttl_seconds: number;
  /* #97: OCR pipeline version fields (from Python backend) */
  pipeline_version?: string;
  last_pipeline_version?: string;
  pipeline_version_summary?: {
    total?: number;
    on_current?: number;
    stale?: number;
  };
  /** DS-4 unified local asset refresh summary (zero OCR API cost, resumable). */
  asset_refresh?: {
    local_rebuildable: number;
    total_stale: number;
    total_papers: number;
    zero_ocr_cost: boolean;
    resumable: boolean;
    vector_reuse_enabled: boolean;
    pipeline_version?: string;
    structure_version?: string;
    arbiter_backend?: string;
  };
  /** Saved OCR evidence only; never establishes local worker ownership. */
  historical_activity?: { current: number; total: number; unsettled: number };
  /** #13: canonical OCR counts. with_pdf is the only honest denominator;
   * no_pdf rows are excluded from pending and reported separately. */
  ocr_counts?: {
    total_rows: number;
    with_pdf: number;
    no_pdf: number;
    parsed: number;
    pending: number;
    failed: number;
    local_rebuildable: number;
    source_conflict?: number;
    pdf_missing?: number;
  };
  items?: MaintenanceItem[];
  /* #135: structured module facts for the settings panel — the single
     source of truth for info-card rows (api key, db, build progress). */
  details?: {
    api_key_configured?: boolean;
    paper_count?: number;
    paper_count_db?: number;
    paper_count_index?: number;
    build_state?: { status?: string; current?: number; total?: number };
  };
}

/** Rust `ocr.upgrades` per-paper state (shared DTO). `action` is the only
 * dispatch authority: upload/retry → cloud OCR, rebuild → local derived
 * rebuild, everything else must not be dispatched. */
export type OcrPaperStateKind =
  | "no_pdf"
  | "pdf_missing"
  | "source_conflict"
  | "source_unknown"
  | "catalog_refresh_pending"
  | "unconfirmed"
  | "submitted"
  | "running"
  | "download_pending"
  | "blocked"
  | "failed"
  | "quarantined"
  | "retry_pending"
  | "local_rebuild"
  | "needs_ocr"
  | "needs_re_ocr"
  | "quality_warning"
  | "current";
export type OcrPaperStateAction =
  | "none"
  | "resolve_pdf"
  | "review_source"
  | "check_submission"
  | "resume"
  | "download"
  | "retry"
  | "rebuild"
  | "upload";

export interface OcrPaperStateDto {
  state: OcrPaperStateKind | string;
  action: OcrPaperStateAction | string;
  reason: string;
}

export interface OcrPlanLike {
  plan_complete?: boolean;
  derived_only_keys?: string[];
  needs_re_ocr_items?: { zotero_key: string }[];
  paper_states?: Record<
    string,
    { state?: string; action?: string; reason?: string } | undefined
  >;
}

/** Exact local-rebuild list. An incomplete plan yields no list — callers
 * must re-detect, never fall back to counts or scope=all. Old daemons
 * (plan_complete absent) keep their derived_only_keys as-is. */
export function exactDerivedOnlyKeys(
  report: OcrPlanLike | null | undefined
): string[] {
  if (!report || report.plan_complete === false) return [];
  const seen = new Set<string>();
  for (const k of report.derived_only_keys ?? []) {
    if (k) seen.add(k);
  }
  return [...seen];
}

const SOURCE_BLOCKED_STATES = new Set([
  "no_pdf",
  "pdf_missing",
  "source_conflict",
  "source_unknown",
  "catalog_refresh_pending",
]);

/** Exact re-upload list (never first-upload papers). When paper_states
 * is present the mapping is strict: only state=needs_re_ocr qualifies
 * (unmapped or first-upload needs_ocr items are excluded). Without any
 * mapping (old daemon) the legacy items list is trusted as-is. */
export function exactNeedsReOcrKeys(
  report: OcrPlanLike | null | undefined
): string[] {
  if (!report || report.plan_complete === false) return [];
  const states = report.paper_states;
  const hasMapping = !!states && Object.keys(states).length > 0;
  const seen = new Set<string>();
  for (const item of report.needs_re_ocr_items ?? []) {
    const key = item?.zotero_key;
    if (!key || seen.has(key)) continue;
    const st = states?.[key];
    if (hasMapping) {
      if (st?.state !== "needs_re_ocr") continue;
    } else if (st?.state && SOURCE_BLOCKED_STATES.has(st.state)) {
      continue;
    }
    seen.add(key);
  }
  return [...seen];
}

export type OcrRunMode = "run" | "redo";

/** Only an explicit replacement plan may discard prior OCR output. */
export function ocrStateBlocksRun(
  ps: { state?: string; action?: string } | undefined | null,
  mode: OcrRunMode = "run"
): boolean {
  if (!ps) return false;
  if (ps.action) {
    if (ps.action === "upload")
      return ps.state === "needs_re_ocr" ? mode !== "redo" : mode !== "run";
    if (ps.action === "retry")
      return mode !== "run" || ps.state === "quarantined";
    if (ps.action === "resume" || ps.action === "download")
      return mode !== "run";
    return true;
  }
  return (
    SOURCE_BLOCKED_STATES.has(ps.state ?? "") ||
    ps.state === "unconfirmed" ||
    ps.state === "submitted" ||
    ps.state === "running" ||
    ps.state === "download_pending" ||
    ps.state === "blocked" ||
    ps.state === "quarantined" ||
    ps.state === "local_rebuild" ||
    ps.state === "current"
  );
}

export function ocrStateBlocksRebuild(
  ps: { state?: string; action?: string } | undefined | null
): boolean {
  if (!ps) return false;
  if (ps.action) return ps.action !== "rebuild";
  return ps.state !== "local_rebuild";
}

export interface ProbeAllEnvelope {
  schema_version: number;
  module: "all";
  updated_at: string;
  modules: Record<string, ProbeEnvelope>;
}
