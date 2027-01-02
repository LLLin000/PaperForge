/**
 * PaperForgeClient — The unified, host-independent TypeScript client for PaperForge.
 *
 * Implements the 5 backend contracts above an abstract Transport seam:
 * - Observation (probe) with generation-aware TTL caching
 * - Deficit (reconcile) read models
 * - Policy & Actions (action registry)
 * - Operations (NDJSON streaming) gated by OperationLock
 * - Authority-write mutations
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  type Transport,
  type StreamOptions,
  type ExecuteOptions,
  type StreamHandle,
  type LongTaskOutcome,
  type StreamDiagnostics,
  type DaemonPushEvent,
} from "./transport";
import type {
  OcrPaperStateDto,
  ProbeAllEnvelope,
  ProbeEnvelope,
} from "./probe-types";

export type {
  OcrPaperStateAction,
  OcrPaperStateDto,
  OcrPaperStateKind,
  OcrRunMode,
} from "./probe-types";
export {
  exactDerivedOnlyKeys,
  exactNeedsReOcrKeys,
  ocrStateBlocksRebuild,
  ocrStateBlocksRun,
} from "./probe-types";
import type {
  ActionRequest,
  ActionRunResult,
  ActionScope,
} from "./action-contract";
import { buildActionArgv } from "./action-contract";
import {
  commandIdentity,
  isTraceEnabled,
  rejectionCode,
  traceConsoleError,
  traceRecord,
} from "./trace";
import { runtimeLogger } from "../services/runtime-logger";

export interface PaperForgeClientOptions {
  transport: Transport;
  vaultPath?: string;
  syncBlockReason?: () => string | null;
  clock?: () => number;
}
export interface ActionDescriptor {
  action_id: string;
  availability?: "available" | "unavailable" | "busy" | string;
  availability_reason?: string;
  execution_mode?: "result" | "stream";
  label_code?: string;
  confirmation?: "none" | "required" | string;
}
export interface RuntimeStatus {
  runtime_ready: boolean;
  runtime_state: "ready" | "attention" | "missing" | string;
  pointer_path: string;
  pointer_version: string | null;
  python_path: string | null;
  python_exists: boolean;
  paperforge_version: string | null;
  version_matches_expected: boolean;
  compatible?: boolean;
  min_engine_version?: string | null;
  deps_lock_matches?: boolean;
  uv_path?: string | null;
  vector_ready: boolean;
  installer: string;
}

export interface OcrPaperRow {
  key: string;
  title?: string;
  title_full?: string;
  status?: string;
  health?: string;
  version?: string;
  finished_at?: string;
  rebuild_finished_at?: string;
  pages?: number;
  blocks?: number;
  figures?: number;
  tables?: number;
  model?: string;
  can_redo?: boolean;
  can_rebuild?: boolean;
  recommended_action?: string;
  fulltext_path?: string;
  authors?: string;
  year?: string | number;
  [key: string]: unknown;
}

export interface ConfigField {
  key: string;
  value: string | boolean;
  stored_value: string | boolean | null;
  source: "default" | "file" | "environment" | "override";
  is_set: boolean;
  type: string;
  default: string | boolean;
  environment: string | null;
  choices: string[];
  writable: boolean;
  allow_empty: boolean;
  vault_relative: boolean;
}

export interface ConfigListData {
  schema_version: number;
  revision: string;
  unknown_keys: string[];
  fields: ConfigField[];
}

export interface ConfigSetData {
  schema_version: number;
  revision: string;
  unknown_keys: string[];
  changed: boolean;
  field: ConfigField;
}

/** Python `config migrate` wire: snapshot meta + changed/dry_run/warnings.
 * It never carries `field` — a per-field DTO is the `config set` shape. */
export interface ConfigMigrateData {
  schema_version: number;
  revision: string;
  unknown_keys: string[];
  changed: boolean;
  dry_run: boolean;
  warnings: string[];
}

export interface ConfigValidateData {
  state: string;
  revision: string | null;
  errors: Array<Record<string, unknown>>;
  warnings: Array<Record<string, unknown>>;
  migration: Record<string, unknown> | null;
}

/** Structured authority rejection/acceptance (render R/P exits rc=1 with a
 * structured JSON body — the reason must survive as data, never as an
 * exception). */
export interface AuthorityMutationResult {
  ok?: boolean;
  reason?: string;
  error?: { code?: string; message?: string } | null;
  [key: string]: unknown;
}

export interface RenderAuditIssue {
  code?: string;
  severity?: string;
  message?: string;
  [key: string]: unknown;
}

export type AnnotationKind =
  | "highlight"
  | "underline"
  | "strikethrough"
  | "area"
  | "note"
  | "textbox"
  | "shape"
  | "ink"
  | "margin"
  | "visual";
export type AnnotationColor =
  | "yellow"
  | "green"
  | "blue"
  | "pink"
  | "red"
  | "purple"
  | "ink"
  | "gray"
  | "transparent";
export type AnnotationIntent =
  | "evidence"
  | "question"
  | "method"
  | "quote"
  | "general";

export interface LinkedAnnotationAnchorDto {
  page: number;
  rects?: number[][];
  exact_text?: string;
  section_path?: string;
  anchor_id?: string;
  figure_id?: string;
  label?: string;
}

export interface AnnotationStyleDto {
  shape_type?: "rect" | "ellipse" | "arrow" | "line";
  stroke_color?: string;
  fill_color?: string;
  stroke_width?: number;
  font_size?: number;
  points?: number[][];
  opacity?: number;
  linked_anchors?: LinkedAnnotationAnchorDto[];
  visual_placement?: "card" | "inline";
  visual_rect?: number[];
  anchor_lang?: string;
  anchor_kind?: string;
  block_id?: string;
  verification_status?:
    | "exact"
    | "ambiguous"
    | "unmatched"
    | "margin_fallback"
    | string;
}

export interface PdfAnnotationDto {
  ann_id: string;
  paper_id: string;
  page: number;
  kind: AnnotationKind;
  color: AnnotationColor | string;
  intent: AnnotationIntent | string;
  author?: "user" | "agent" | string;
  lens?: string;
  grounding_tier?: string;
  exact_text: string;
  comment: string;
  tags: string[];
  rects: number[][];
  style?: AnnotationStyleDto;
  section_path: string;
  block_id: string;
  figure_id: string;
  crop_asset_rel: string;
  embed_wikilink: string;
  pdf_sha256: string;
  created_at: string;
  updated_at: string;
  provenance_status?: "verified" | "changed" | "unknown" | string;
}

export interface MemoryFacetDto {
  facet: string;
  label: string;
  content: string;
  revision: number;
  updated_at: string;
}

export interface PaperMemoryCardDto {
  paper_id: string;
  updated_at: string;
  facet_count: number;
  facets: MemoryFacetDto[];
}

export interface MemoryHistoryEntryDto {
  facet: string;
  label: string;
  content: string;
  revision: number;
  created_at: string;
}

export interface ClearMemoryFacetResultDto {
  paper_id: string;
  facet: string;
  removed: number;
}

export interface VersionsResetLiveResultDTO {
  intent: string;
  key: string;
  source_path: string;
  target_path: string;
  provenance_cleared: boolean;
}

export interface ZoteroCollectionInfoDto {
  key: string;
  name: string;
  parent_key?: string | null;
  path: string;
  direct_item_count: number;
  item_count: number;
  top_level: boolean;
}

export interface ZoteroDetectDto {
  found: boolean;
  zotero_dir: string;
  total_papers: number;
  collections: ZoteroCollectionInfoDto[];
}

export interface NativeGroundQuoteOptions {
  kind?: "quote" | "figure" | "table";
  pageHint?: number;
  sectionHint?: string;
  strictVerify?: boolean;
  ocrDir?: string;
  vaultPath?: string;
}

export interface NativeGroundQuoteResultDto {
  status: string;
  stage?: string;
  page?: number | null;
  rects?: number[][];
  figure_id?: string | null;
  anchor_id?: string | null;
  block_id?: string | null;
  confidence?: number;
  matched_text?: string | null;
  [key: string]: unknown;
}

export interface NativeGroundQuoteDto {
  ocr_dir: string;
  indexed_blocks: number;
  indexed_objects: number;
  result: NativeGroundQuoteResultDto;
}

export interface NativeZoteroDiscoverDto {
  found: boolean;
  location_status:
    | "inside_vault"
    | "outside_with_junction"
    | "outside_no_junction"
    | "detected"
    | "missing"
    | string;
  zotero_data_dir: string | null;
  sqlite_path: string | null;
  base_attachment_path: string | null;
  junction_path: string | null;
  target_dir: string | null;
}

export interface NativeZoteroCollectionsDto {
  found: boolean;
  snapshot_mode: string;
  zotero_data_dir: string;
  total_papers: number;
  count: number;
  collections: ZoteroCollectionInfoDto[];
}

export interface SdkOcrCapabilityDto {
  registered_tools: string[];
  capability: {
    tool: string;
    available: boolean;
    tool_version?: string;
    protocol_version?: string;
    operations?: string[];
    [key: string]: unknown;
  } | null;
}

export interface SdkOcrRunResultDto {
  status: string;
  tool?: string;
  operation?: string;
  metadata?: Record<string, unknown>;
  error?: { code?: string; message?: string } | null;
  [key: string]: unknown;
}

export interface NativeEmbedStatusDto {
  available: boolean;
  program?: string;
  running?: boolean;
  [key: string]: unknown;
}

export interface KernelStateDto {
  vault: string | null;
  config_state: {
    status:
      | "ok"
      | "migration_required"
      | "missing"
      | "corrupt"
      | "no_vault"
      | string;
    code?: string;
    legacy_keys?: string[];
    schema_version?: number;
    path?: string;
    suggested_action?: string;
    [key: string]: unknown;
  };
  engine_capabilities: {
    daemon: { available: boolean; version?: string; [key: string]: unknown };
    ocr_rs: {
      available: boolean;
      path?: string | null;
      [key: string]: unknown;
    };
    embed: {
      available: boolean;
      binary_available?: boolean;
      model_ready?: boolean;
      running?: boolean;
      program?: string | null;
      model_dir?: string | null;
      [key: string]: unknown;
    };
    zotero: {
      available: boolean;
      location_status?: string;
      zotero_data_dir?: string | null;
      [key: string]: unknown;
    };
    ground: { available: boolean; [key: string]: unknown };
    python_optional: {
      available: boolean;
      required?: boolean;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  credentials: Record<string, Record<string, unknown>>;
  active_jobs: unknown[];
  recommended_action: string;
  [key: string]: unknown;
}

export interface NativeEmbedSearchOptions {
  db?: string;
  vault?: string;
  mode?: "hybrid" | "vector" | "bm25" | string;
  docId?: string;
  kind?: string;
  modelDir?: string;
  model?: string;
  provider?: string;
  baseUrl?: string;
  dim?: number;
  limit?: number;
  offset?: number;
  maxPerDoc?: number;
  rewrite?: boolean;
  rerank?: boolean;
  timeoutMs?: number;
}

export interface NativeEmbedHitDto {
  doc_id: string;
  unit_id: string;
  kind: string;
  section_path: string;
  page?: number | null;
  block_id?: string | null;
  text: string;
  score: number;
  evidence_confidence?: number;
  rrf_score?: number;
  bm25_score?: number;
  vec_score?: number;
  bm25_rank?: number | null;
  body_vec_rank?: number | null;
  object_vec_rank?: number | null;
  channels?: string[];
  query_intent?: string;
  metadata?: Record<string, unknown>;
}

export interface NativeEmbedSearchResultDto {
  query: string;
  mode: string;
  expanded_variants: string[];
  hits: NativeEmbedHitDto[];
  fallback?: boolean;
  duration_ms?: number;
  duration_us?: number;
  mode_requested?: string;
  mode_effective?: string;
}

export interface NativeEmbedIndexOptions {
  db?: string;
  units?: Array<Record<string, unknown>>;
  input?: string;
  modelDir?: string;
  model?: string;
  provider?: string;
  baseUrl?: string;
  dim?: number;
  batchSize?: number;
  timeoutMs?: number;
}

export interface NativeEmbedIndexResultDto {
  docs_total?: number;
  docs_updated?: number;
  units_input?: number;
  units_inserted?: number;
  units_updated?: number;
  units_skipped?: number;
  units_removed?: number;
  provider?: string;
  model?: string;
  dimension?: number;
  duration_ms?: number;
  duration_us?: number;
  [key: string]: unknown;
}

export interface NativeEmbedRelationsOptions {
  db?: string;
  limit?: number;
  timeoutMs?: number;
}

export interface NativeEmbedRelationHitDto {
  doc_id: string;
  score: number;
  unit_count?: number;
  [key: string]: unknown;
}

export interface NativeEmbedRelationsResultDto {
  doc_id: string;
  relations: NativeEmbedRelationHitDto[];
  duration_ms?: number;
  duration_us?: number;
}

export interface NativeTransStatusDto {
  available: boolean;
  program?: string | null;
  [key: string]: unknown;
}

export interface NativeTransLayoutOptions {
  pages?: number[];
  targetLang?: string;
  force?: boolean;
  vault?: string;
  timeoutMs?: number;
}

export interface NativeTransLayoutBlockDto {
  block_id?: string;
  id?: string;
  page: number;
  stream?: string;
  role?: string;
  bbox?: number[];
  source_rects?: number[][];
  target_rects?: number[][];
  source_text?: string;
  target_text?: string;
  preserve_original_mask?: boolean;
  fitted_font_size_pt?: number;
  line_count_est?: number;
  overflow_policy?: string;
  status?: string;
  [key: string]: unknown;
}

export interface NativeTransLayoutPayloadDto {
  schema_version?: number | string;
  doc_id?: string;
  paper_key?: string;
  target_lang?: string;
  model?: string | Record<string, unknown>;
  page_count?: number;
  translated_pages?: number[];
  blocks?: NativeTransLayoutBlockDto[];
  complete?: boolean;
  [key: string]: unknown;
}

export interface NativeTransLayoutDto {
  cached: boolean;
  paper_key: string;
  target_lang: string;
  cache_path?: string;
  layout: NativeTransLayoutPayloadDto;
  [key: string]: unknown;
}

export interface NativeTransBaseOptions {
  paperKey: string;
  pdfPath?: string;
  targetLang?: string;
  sourceLang?: string;
  vault?: string;
  timeoutMs?: number;
}

export interface NativeTransPdfOptions extends NativeTransBaseOptions {
  force?: boolean;
  provider?: string;
  baseUrl?: string;
  model?: string;
}

export interface NativeTransPdfDto {
  cached: boolean;
  paper_key: string;
  target_lang: string;
  pdf_path: string;
  size_bytes: number;
  elapsed_ms?: number;
  [key: string]: unknown;
}

export type NativeTransPaperStatusState =
  | "none"
  | "queued"
  | "translating"
  | "done"
  | "failed"
  | "stale";

export interface NativeTransPaperStatusDto {
  status: NativeTransPaperStatusState;
  paper_key: string;
  target_lang: string;
  cache_path?: string;
  cache_bytes?: number;
  has_trans_bin: boolean;
  has_api_key: boolean;
  has_ocr_bundle?: boolean;
  ocr_bundle_missing?: boolean;
  keyless?: boolean;
  cache_incomplete?: boolean;
  missing_units?: number;
  tasks_hit?: number;
  tasks_total?: number;
  page_count?: number;
  job_id?: string;
  progress_pct?: number;
  stage?: string;
  error?: string;
}

export interface NativeTransStartDto {
  job_id: string;
  status: "queued" | "translating";
  coalesced?: boolean;
  paper_key: string;
  target_lang: string;
}

export interface NativeTransRenderDto {
  paper_key: string;
  target_lang: string;
  pdf_bytes: Uint8Array;
  bytes: number;
  cache_bytes?: number;
  elapsed_ms?: number;
  source?: string;
  cache_incomplete?: boolean;
  missing_units?: number;
  tasks_hit?: number;
  tasks_total?: number;
  warning?: string;
}

export type ReconstructLayoutMode = "zen" | "journal";
export type ReconstructLangMode = "zh" | "bilingual" | "en";
export type ReconstructThemeMode = "light" | "dark" | "system";

export interface NativeReconstructStatusDto {
  available: boolean;
  paper_key: string;
  preferred_source?: string | null;
  has_xml?: boolean;
  has_html?: boolean;
  has_bundle?: boolean;
  has_translation_cache?: boolean;
  cached_html_path?: string | null;
  cached_jats_path?: string | null;
  xml_paths?: string[];
  html_paths?: string[];
  reason?: string;
  [key: string]: unknown;
}

export interface NativeReconstructRenderOptions {
  layout?: ReconstructLayoutMode;
  target_lang?: string;
  force?: boolean;
  embed?: boolean;
  vault?: string;
  timeoutMs?: number;
}

export interface NativeReconstructItemRef {
  id: string;
  label?: string;
  title?: string;
  caption?: string;
  level?: number;
  page?: number;
}

export interface NativeReconstructRenderDto {
  paper_key: string;
  source_kind: string;
  route_reason?: string;
  html: string;
  html_path?: string;
  jats_path?: string;
  assets_base_dir?: string;
  has_translation?: boolean;
  outline?: NativeReconstructItemRef[];
  tables?: NativeReconstructItemRef[];
  figures?: NativeReconstructItemRef[];
  stats?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface NativeFetchStatusDto {
  available: boolean;
  program?: string | null;
  chrome_session_ready?: boolean;
  [key: string]: unknown;
}

export interface NativeFetchRunOptions {
  zoteroCollection?: string;
  autoSync?: boolean;
  orgFolderId?: string;
  targetZoteroKey?: string;
  browser?: boolean;
  interactive?: boolean;
  ensurePdf?: boolean;
  vault?: string;
  timeoutMs?: number;
}

export interface NativeFetchRunDto {
  ok?: boolean;
  error_code?: string;
  error_message?: string;
  query: string;
  zotero_collection?: string | null;
  auto_sync: boolean;
  synced: boolean;
  resolved_zotero_key?: string | null;
  assigned_folder_id?: string | null;
  local_pdf_archived?: boolean;
  local_pdf_path?: string | null;
  zotero_status?: string | null;
  zotero_offline?: boolean;
  fetch: Record<string, unknown>;
  sync?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface NativeProviderModelsDto {
  models: string[];
  total: number;
  elapsed_ms: number;
  ok?: boolean;
  error_code?: string;
  error?: string;
}

export interface NativeProviderTestDto {
  reachable: boolean;
  latency_ms: number;
  message: string;
  model_count?: number;
}

export interface NativeFetchSchoolDto {
  id: string;
  name: string;
  chinese_name?: string;
  kind?: string;
  webvpn_base?: string;
  aliases?: string[];
}

export interface NativeFetchDiagnosticsDto {
  available: boolean;
  network_mode: "campus_direct" | "webvpn" | "proxy" | "oa_only" | string;
  school_id?: string;
  school_name?: string;
  institution_mode?: "auto" | "direct" | "webvpn" | string;
  webvpn_base?: string;
  webvpn_valid?: boolean;
  chrome_ready?: boolean;
  chrome_path?: string;
  session_count?: number;
  proxy_url?: string;
  unpaywall_email?: string;
  configured_keys?: {
    openalex?: boolean;
    elsevier?: boolean;
    wiley?: boolean;
    springer?: boolean;
  };
  details?: Record<string, unknown>;
}

export interface NativeFetchConfigureOpts {
  school_id?: string;
  school_name?: string;
  institution_mode?: string;
  institution_enabled?: boolean;
  webvpn_base?: string;
  webvpn_kind?: string;
  network_proxy?: string;
  unpaywall_email?: string;
  openalex_api_key?: string;
  elsevier_api_key?: string;
  wiley_tdm_token?: string;
  springer_api_key?: string;
}

function unwrapNativeRpcObject(raw: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const top = parsed as Record<string, unknown>;
  if (top.ok === false || top.status === "failed") return null;
  if (
    top.ok === true &&
    top.data &&
    typeof top.data === "object" &&
    !Array.isArray(top.data)
  ) {
    const data = top.data as Record<string, unknown>;
    if (data.ok === false || data.status === "failed") return null;
    return data;
  }
  return top;
}

type UnwrappedNativeRpcResult =
  | { ok: true; data: Record<string, unknown> }
  | {
      ok: false;
      error_code: string;
      error_message: string;
      details?: Record<string, unknown>;
    };

function extractRpcErrorFields(obj: Record<string, unknown>): {
  error_code: string;
  error_message: string;
} {
  const errField = obj.error;
  const errObj =
    errField && typeof errField === "object" && !Array.isArray(errField)
      ? (errField as Record<string, unknown>)
      : null;
  const rawCode =
    (typeof obj.error_code === "string" && obj.error_code.trim()) ||
    (typeof errObj?.code === "string" && errObj.code.trim()) ||
    (typeof obj.code === "string" && obj.code.trim()) ||
    (typeof obj.reason === "string" && obj.reason.trim()) ||
    "RPC_ERROR";
  const rawMsg =
    (typeof obj.error_message === "string" && obj.error_message.trim()) ||
    (typeof errObj?.message === "string" && errObj.message.trim()) ||
    (typeof errField === "string" && errField.trim()) ||
    (typeof obj.message === "string" && obj.message.trim()) ||
    rawCode;
  return {
    error_code: rawCode.toUpperCase(),
    error_message: rawMsg,
  };
}

/**
 * Unwrap a daemon RPC JSON envelope while preserving structured `{ ok: false, error_code, error_message }`
 * responses instead of collapsing them to `null`. Unparseable non-JSON strings still return `null`.
 */
function unwrapNativeRpcWithError(
  raw: string
): UnwrappedNativeRpcResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const top = parsed as Record<string, unknown>;
  if (top.ok === false || top.status === "failed") {
    const { error_code, error_message } = extractRpcErrorFields(top);
    const details =
      top.data && typeof top.data === "object" && !Array.isArray(top.data)
        ? (top.data as Record<string, unknown>)
        : undefined;
    return { ok: false, error_code, error_message, details };
  }
  if (
    top.ok === true &&
    top.data &&
    typeof top.data === "object" &&
    !Array.isArray(top.data)
  ) {
    const data = top.data as Record<string, unknown>;
    if (data.ok === false || data.status === "failed") {
      const { error_code, error_message } = extractRpcErrorFields(data);
      return { ok: false, error_code, error_message, details: data };
    }
    return { ok: true, data };
  }
  return { ok: true, data: top };
}

function unwrapNativeEmbedEnvelope(raw: string): {
  payload: Record<string, unknown>;
  metrics: Record<string, unknown>;
} | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const top = parsed as Record<string, unknown>;
  if (top.ok === false || top.status === "failed") return null;

  // Unwrap daemon envelope: { ok: true, data: <embed RunResult> }
  const outer =
    top.ok === true &&
    top.data &&
    typeof top.data === "object" &&
    !Array.isArray(top.data)
      ? (top.data as Record<string, unknown>)
      : top;
  if (outer.ok === false || outer.status === "failed") return null;

  const metrics =
    outer.metrics &&
    typeof outer.metrics === "object" &&
    !Array.isArray(outer.metrics)
      ? (outer.metrics as Record<string, unknown>)
      : {};

  // Unwrap embed RunResult envelope: { status: "succeeded", data: {...}, metrics: {...} }
  const payload =
    outer.data && typeof outer.data === "object" && !Array.isArray(outer.data)
      ? (outer.data as Record<string, unknown>)
      : outer;

  return { payload, metrics };
}

function normalizeEvidenceType(kind: unknown): EvidenceType {
  const k = String(kind ?? "body").toLowerCase();
  if (k === "figure" || k === "table" || k === "object") return k;
  return "body";
}

function mapNativeEmbedHitToEvidence(
  hit: NativeEmbedHitDto
): EvidenceResultDto {
  const meta =
    hit.metadata &&
    typeof hit.metadata === "object" &&
    !Array.isArray(hit.metadata)
      ? hit.metadata
      : {};
  const str = (v: unknown): string | undefined =>
    typeof v === "string" && v.length > 0 ? v : undefined;
  const page =
    typeof hit.page === "number" && Number.isFinite(hit.page) ? hit.page : null;
  const sectionPath =
    typeof hit.section_path === "string" ? hit.section_path : "";
  const structurePath = sectionPath
    ? sectionPath
        .split(/\s*(?:>|\/)\s*/)
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  const score =
    typeof hit.score === "number" && Number.isFinite(hit.score) ? hit.score : 0;

  return {
    paper_id: hit.doc_id,
    zotero_key: str(meta.zotero_key) ?? hit.doc_id,
    unit_id: hit.unit_id,
    evidence_type: normalizeEvidenceType(hit.kind),
    title: str(meta.title),
    first_author: str(meta.first_author),
    year:
      typeof meta.year === "string" || typeof meta.year === "number"
        ? meta.year
        : undefined,
    journal: str(meta.journal),
    domain: str(meta.domain),
    text: hit.text,
    caption_text: str(meta.caption_text),
    object_label: str(meta.object_label),
    section_title: sectionPath || undefined,
    heading: sectionPath || undefined,
    structure_path: structurePath,
    page_span: page !== null ? [page] : undefined,
    pdf_anchor:
      page !== null && page > 0
        ? {
            status: "page",
            page,
            rects: [],
            grounding_tier: "L2_page",
            anchor_id: hit.unit_id || hit.block_id || "",
            confidence:
              typeof hit.evidence_confidence === "number"
                ? hit.evidence_confidence
                : 0,
          }
        : undefined,
    source_block_ids: hit.block_id ? [hit.block_id] : undefined,
    score,
    main_note_path: str(meta.main_note_path),
    note_path: str(meta.note_path),
    has_pdf: typeof meta.has_pdf === "boolean" ? meta.has_pdf : undefined,
    retrieval_scores: {
      final_score: score,
      rrf_score: typeof hit.rrf_score === "number" ? hit.rrf_score : 0,
      bm25_score: typeof hit.bm25_score === "number" ? hit.bm25_score : 0,
      vec_score: typeof hit.vec_score === "number" ? hit.vec_score : 0,
      body_vec_score: 0,
      object_vec_score: 0,
      channels: Array.isArray(hit.channels)
        ? hit.channels.map((c) => String(c))
        : [],
      query_intent:
        typeof hit.query_intent === "string" ? hit.query_intent : "",
    },
    ...(meta.status &&
    typeof meta.status === "object" &&
    !Array.isArray(meta.status)
      ? { status: meta.status as EvidenceQualityStatusDto }
      : {}),
  };
}

export interface OrgFolderDto {
  id: string;
  parent_id: string | null;
  name: string;
  color: string;
  sort_order: number;
  path: string;
  count: number;
}

export interface OrgTreeCountsDto {
  total: number;
  uncategorized: number;
  missing_pdf: number;
}

export interface OrgTreeDto {
  folders: OrgFolderDto[];
  memberships: Record<string, string[]>;
  counts: OrgTreeCountsDto;
}

export interface OrgFolderMutationDto {
  folder: OrgFolderDto;
  updated_notes?: number;
  tree?: OrgTreeDto;
}

export interface OrgFolderDeleteDto {
  deleted_ids: string[];
  updated_notes?: number;
  tree?: OrgTreeDto;
}

export interface OrgAssignResultDto {
  folder_id: string;
  added: number;
  removed: number;
  updated_notes?: number;
  tree?: OrgTreeDto;
}

export interface BasePaperRowDto {
  zotero_key: string;
  citation_key?: string;
  title: string;
  first_author: string;
  year: string;
  journal: string;
  impact_factor: string;
  impact_factor_source?: string;
  journal_partition?: string;
  domain: string;
  collections?: string[];
  projects?: string[];
  org_folder_ids?: string[];
  abstract?: string;
  doi?: string;
  pmid?: string;
  has_pdf: boolean;
  pdf_file_missing?: boolean;
  do_ocr: boolean;
  analyze: boolean;
  ocr_status: string;
  deep_reading_status: string;
  index_status?:
    | "indexed"
    | "indexed_text_only"
    | "indexing"
    | "pdf_only"
    | "needs_repair"
    | "no_pdf"
    | string;
  body_units_count?: number;
  valid_vector_count?: number;
  main_note_path: string;
  pdf_path?: string;
  pdf_paths?: string[];
  user_ann_count: number;
  agent_ann_count: number;
  memory_facet_count: number;
  memory_updated_at: string;
  needs_diagnostic: boolean;
  zotero_out_of_scope?: boolean;
  out_of_scope_collections?: string[];
  inbox_collection?: string;
}

export interface InboxEngineStateDto {
  slot: string;
  state:
    | "uninitialized"
    | "bound_default"
    | "bound_escalated"
    | "bound_custom"
    | "rebound_by_key"
    | "missing_in_zotero"
    | string;
  managed_marker: string;
  zotero_key: string;
  zotero_name: string;
  base_rel_path: string;
  collision_from: string;
  user_override: boolean;
  updated_at: string;
}

export interface BaseTableSnapshotDto {
  seq: number;
  updated_at: string;
  state_authority?: "sqlite" | "legacy_json_fallback" | string;
  inbox_collection?: string;
  inbox_collection_key?: string;
  inbox_base_path?: string;
  inbox_state?: InboxEngineStateDto | null;
  selected_zotero_collections?: string[];
  rows: Record<string, BasePaperRowDto>;
}

export interface ClearAgentAnnotationsResultDto {
  paper_id: string;
  deleted_count: number;
  deleted_ids: string[];
}

export interface IndexPlanDto {
  total_selected: number;
  needs_ocr_keys: string[];
  skip_ocr_keys: string[];
  needs_memory_keys: string[];
  needs_embed_keys: string[];
  already_indexed_keys: string[];
  no_pdf_keys: string[];
  needs_ocr_pages: number;
  ocr_configured: boolean;
  embedding_configured: boolean;
  target_status: string;
  target_label: string;
  degraded_to_ocr_only: boolean;
  upload_disclosure: string;
  ocr_provider_label?: string;
  embedding_provider_label?: string;
  vector_substrate_compatible?: boolean;
  vector_substrate_state?: string;
  vector_rebuild_required?: boolean;
  requires_remote_upload?: boolean;
  plan_token?: string;
  pdf_replaced_keys?: string[];
}

export interface PaperBoardDto {
  paper?: Record<string, unknown>;
  tier1_inventory?: {
    index_status?: string;
    derived_stale?: boolean;
    structure_valid?: boolean;
    ocr_asset_state?: string;
    page_count?: number;
    blocks_ready?: boolean;
    fulltext_ready?: boolean;
    body_units_count?: number;
    expected_unit_count?: number;
    vector_metadata_count?: number;
    valid_vector_count?: number;
    semantic_ready?: boolean;
    ocr_upgrade?: {
      available?: boolean;
      lazy_structure_available?: boolean;
      cost?: string;
    };
    structure_tree?: {
      version?: string;
      nodes?: Array<{
        node_id?: string;
        parent_id?: string | null;
        title?: string;
        path?: string[];
        depth?: number;
        level?: number;
        page_span?: number[];
        document_order?: number;
        bbox_norm?: number[];
      }>;
    } | null;
    objects?: Array<{
      id?: string;
      kind?: string;
      page?: number;
      caption?: string;
      bbox_norm?: number[];
    }>;
  };
  tier2_user_signals?: Record<string, unknown>;
  tier3_artifact_pointers?: Record<string, unknown>;
}

export interface PaperPdfContextDto {
  paper_id: string;
  title: string;
  pdf_abs_path: string;
  pdf_vault_rel: string;
  pdf_locator: string;
  is_vault_relative: boolean;
  pdf_sha256: string;
  page_count: number;
  workspace_rel: string;
  note_rel_path: string;
  annotations: PdfAnnotationDto[];
}

export interface DiagnosticFulltextDto {
  paper_id: string;
  content: string;
  truncated: boolean;
  total_lines: number;
  total_chars: number;
}

export interface RenderAuditPaper {
  paper_key?: string;
  issues?: RenderAuditIssue[];
  [key: string]: unknown;
}

export interface RenderAuditDTO {
  state?: string;
  papers?: RenderAuditPaper[];
  summary?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface VaultProvenanceDto {
  state:
    | "fresh_or_foreign"
    | "standard_current"
    | "veteran_legacy"
    | "veteran_rescue"
    | string;
  needs_upgrade: boolean;
  confidence?: "high" | "medium" | "none" | string;
  signals?: string[];
  tier1_evidence?: string[];
  tier2_evidence?: string[];
  legacy_engine_dir?: string | null;
  is_heavy_cutover?: boolean;
  heavy_dir_entries?: number;
}

export interface VaultUpgradeItemDto {
  id: string;
  area: string;
  title: string;
  detail: string;
  count?: number;
  fast_cutover?: boolean;
  impact?: "experience_critical" | "minor" | string;
  remediation?: string;
  keys?: string[];
}

export interface VaultCleanupCandidateDto {
  id: string;
  path: string;
  bytes: number;
  reason: string;
}

export interface VaultReconcileResultDto {
  reconciled: boolean;
  skipped: boolean;
  reason: string;
  reconcile_epoch: number;
  last_reconciled_version?: string;
  last_reconciled_at?: string;
  db_reconciled?: boolean;
  workspace_registry_upserted?: number;
  workspace_registry_removed?: number;
  papers_paths_healed?: number;
  index_normalized?: boolean;
  index_entries_updated?: number;
  bases_refreshed?: string[];
  state_seq?: number;
  [key: string]: unknown;
}

export interface VaultHealthFindingDto {
  finding_id: string;
  check_id: string;
  category: string;
  tier: 0 | 1 | 2 | 3;
  title_zh: string;
  title_en: string;
  summary_zh: string;
  summary_en: string;
  affected_count: number;
  reclaimable_bytes: number;
  safety_evidence: Record<string, unknown>;
  samples: string[];
  action_kind: string;
  reversible: boolean;
  barrier_required: boolean;
  dismissed: boolean;
  blocker?: string | null;
}

export interface VaultHealthScanDto {
  scan_id: string;
  mode: "fast" | "deep";
  scanned_at: string;
  elapsed_ms: number;
  counts: {
    tier0: number;
    tier1: number;
    tier2: number;
    tier3: number;
    total: number;
    actionable: number;
  };
  findings: VaultHealthFindingDto[];
  blocked_reason: string | null;
  vault_state_seq: number;
}

export interface VaultHealthApplyDto {
  ok: boolean;
  dry_run: boolean;
  applied: Array<Record<string, unknown>>;
  skipped: Array<Record<string, unknown>>;
  failed: Array<Record<string, unknown>>;
  trash_batch_ids: string[];
  audit_event_ids: string[];
  rescan_summary: Record<string, unknown>;
}

export interface VaultHealthAuditEventDto {
  event_id: string;
  timestamp: string;
  action: string;
  check_id: string;
  finding_id: string;
  tier: number;
  affected_count: number;
  status: string;
  summary: string;
  trash_batch_id?: string | null;
  rollback_kind?: string | null;
}

export interface VaultUpgradePlanDto {
  fast_summary?: boolean;
  vault: string;
  provenance: VaultProvenanceDto;
  census: Record<string, unknown>;
  manifest?: Record<string, unknown> | null;
  manifest_state?: {
    heal_pending?: boolean;
    post_upgrade_sync_pending?: boolean;
    ocr_page_cache_audit_pending?: boolean;
    heavy_cutover_pending?: boolean;
    legacy_conflicts_preserved?: boolean;
  };
  rollback_available: boolean;
  category_a_auto: VaultUpgradeItemDto[];
  category_b_reconfig: VaultUpgradeItemDto[];
  category_c_tamper: VaultUpgradeItemDto[];
  cleanup_candidates: VaultCleanupCandidateDto[];
  summary: {
    auto_count: number;
    fast_cutover_count?: number;
    progressive_heal_count?: number;
    reconfig_critical_count: number;
    reconfig_minor_count: number;
    tamper_count: number;
    cleanup_candidate_count: number;
    ocr_atoms: {
      total: number;
      current: number;
      rebuild_derived_local: number;
      backfill_from_result_json: number;
      re_ocr_needed: number;
    };
  };
}

export interface VaultUpgradeApplyResultDto {
  dry_run: boolean;
  applied: boolean;
  status?: "completed" | "partial_success" | "failed" | string;
  fast_cutover?: boolean;
  backup_dir?: string;
  executed_steps: Array<Record<string, unknown>>;
  errors: Array<{ step: string; error: string }>;
  post_check?: VaultUpgradePlanDto;
}

export interface VaultUpgradeHealResultDto {
  processed_workspaces: number;
  paper_meta_cleaned: number;
  legacy_notes_renamed: number;
  visual_assets_synced: number;
  ocr_backfilled: number;
  workspace_registry_upserted: number;
  ocr_catalog_total: number;
  skipped_isolated: Array<{ key: string; reason: string }>;
}

export interface VaultUpgradeRollbackResultDto {
  rolled_back: boolean;
  reason?: string;
  backup_dir?: string;
  restored?: string[];
}

export interface OcrUpgradeRuleSummaryDto {
  id: string;
  stage: string;
  target_version: number;
  cost: "derived_only" | "cloud_ocr" | string;
  summary_zh?: string;
  summary_en?: string;
  count: number;
}

export interface OcrUpgradeStateCountsDto {
  up_to_date: number;
  upgradeable_local: number;
  retry_pending: number;
  quarantined: number;
  needs_re_ocr: number;
  cloud_upgrade_available: number;
}

export interface OcrQuarantinedPaperDto {
  zotero_key: string;
  error_class: string;
  error_code: string;
  error_msg: string;
  retry_count: number;
  failed_sig: string;
  remediation_zh: string;
  remediation_en: string;
}

export interface OcrNeedsReOcrItemDto {
  zotero_key: string;
  reason_code?: string;
}

export interface OcrUpgradesReportDto {
  native_rust?: boolean;
  /** Rust incremental catalog sync flag (Main-owned daemonOcrUpgrades). */
  catalog_refresh_needed?: boolean;
  /** False = plan partial: lists/counts are not dispatch authority. Absent = old daemon. */
  plan_complete?: boolean;
  /** Surfacing sync-ocr-plan failures instead of silently swallowing them. */
  refresh_error?: string;
  refresh_error_code?: "runtime_outdated" | "refresh_failed";
  paper_states?: Record<string, OcrPaperStateDto>;
  scope?: "vault" | "paper" | string;
  target_engine_version: string;
  target_sig?: string;
  target_stage_versions?: Record<string, number>;
  evaluated_papers: number;
  upgradeable_count: number;
  derived_only_count: number;
  cloud_ocr_count: number;
  quarantined_count?: number;
  needs_re_ocr_count?: number;
  needs_re_ocr_items?: OcrNeedsReOcrItemDto[];
  retry_pending_count?: number;
  state_counts?: OcrUpgradeStateCountsDto;
  by_rule?: Record<string, number>;
  rule_summaries?: Record<string, OcrUpgradeRuleSummaryDto>;
  derived_only_keys?: string[];
  quarantined_items?: OcrQuarantinedPaperDto[];
  ocr_atoms?: {
    total: number;
    current: number;
    rebuild_derived_local: number;
    backfill_from_result_json: number;
    re_ocr_needed: number;
  };
}

export interface DaemonJobDto {
  job_id: string;
  trace_id?: string;
  vault: string;
  kind: "sync" | "ocr" | "embed" | "upgrade.heal" | string;
  scope_key?: string;
  source?: "background" | "stream" | string;
  stream_id?: string | null;
  status:
    | "queued"
    | "running"
    | "cancelling"
    | "succeeded"
    | "failed"
    | "cancelled"
    | string;
  current: number;
  total: number;
  progress_pct?: number | null;
  phase: string;
  item_id: string;
  priority_key?: string | null;
  started_at: number;
  finished_at?: number | null;
  duration_ms?: number;
  exit_code?: number | null;
  error?: string;
  pid?: number | null;
}

export interface DaemonNoticeDto {
  notice_id: string;
  trace_id?: string;
  level: "info" | "success" | "warning" | "error" | string;
  code: string;
  title: string;
  detail: string;
  vault: string | null;
  created_at: number;
  acked: boolean;
}

export interface DaemonHealthDto {
  ok: boolean;
  backend?: string;
  pid: number;
  parent_pid: number | null;
  uptime_sec: number;
  rss_bytes: number;
  rss_mb: number;
  heavy_modules_loaded: string[];
  active_jobs: DaemonJobDto[];
  unacked_notice_count: number;
  cached_vaults: Array<Record<string, unknown>>;
}

export interface PaperStatusDTO {
  [key: string]: unknown;
}

export interface ActionPreflightDTO {
  action_id?: string;
  availability?: string;
  preflight?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface VersionEntryDTO {
  label: string;
  created_at: string;
  source: string;
  renderer_version?: string;
  structured_content_hash?: string;
  fulltext_size: number;
  /** Canonical artifact path constructed by Python — the UI reads ONLY this. */
  source_path?: string;
}

export interface PaperVersionInfoDTO {
  key: string;
  title: string;
  versions: VersionEntryDTO[];
  current_label: string;
  current_path?: string;
  total_size: number;
}

export interface VersionSidecarImpactDTO {
  scope: string;
  annotations: {
    total: number;
    human: number;
    ai: number;
    verified: number;
    changed: number;
    unknown: number;
  };
  memory_card_facets: number;
  drift_warning: boolean;
}

export interface VersionShowDTO {
  versions: VersionEntryDTO[];
  current_label: string;
  current_path: string;
  restored_pinned?: boolean;
  sidecar_impact?: VersionSidecarImpactDTO;
}

export interface VersionPathsDTO {
  label: string;
  kind: "version" | "legacy_backup";
  source_path: string;
  current_path: string;
}

export interface DashboardStatsData {
  stats?: Record<string, unknown>;
  permissions?: Record<string, boolean>;
  items?: PaperIndexItem[];
  [key: string]: unknown;
}

export interface ResearchSource {
  path: string;
  physical_page: number;
  printed_page?: string;
  basis: "recorded" | "user_confirmed" | "exact_text";
  anchor?: string;
  sha256?: string;
}
export interface ResearchProvenance {
  status: string;
  basis: string;
  reason?: string;
  evidence?: Record<string, unknown>;
}
export interface ResearchRecord {
  id: string;
  paper_id: string;
  created_at: string;
  excerpt: string;
  usage: string;
  context: string;
  section: string;
  note: string;
  record_status: "active" | "corrected";
  verified: boolean;
  source?: ResearchSource;
  provenance: ResearchProvenance;
  matched_fields: string[];
  corrections: Array<{ id: string; correction: string; reason: string }>;
}

export interface PaperIndexItem {
  zotero_key?: string;
  title?: string;
  domain?: string;
  note_path?: string;
  pdf_path?: string;
  ocr_status?: string;
  deep_reading_status?: string;
  [key: string]: unknown;
}

/** Canonical paper identity, resolved by Python from the active path. */
export interface PaperIdentity {
  kind: "paper" | "domain" | "unknown";
  zotero_key?: string;
  domain?: string;
  entry?: PaperIndexItem | null;
}

export interface MemoryDetailData {
  paper_count_db?: number;
  fresh?: boolean;
  needs_rebuild?: boolean;
  [key: string]: unknown;
}

export interface EmbedStatusData {
  model?: string;
  mode?: string;
  deps_installed?: boolean;
  body_chunk_count?: number;
  object_chunk_count?: number;
  chunk_count?: number;
  total_chunks?: number;
  build_state?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface AgentSessionDto {
  session_id: string;
  client_name: string;
  client_version?: string;
  vault?: string;
  pid?: number;
  connected_at?: string;
  last_seen_at?: string;
  current_tool?: string | null;
  status?: "connected" | "ready";
  setup_steps?: {
    connected?: boolean;
    instructions_injected?: boolean;
    vault_reconciled?: boolean;
    skill_ready?: boolean;
  };
}

export interface AgentPresenceSnapshotDto {
  state: "unconnected" | "configured_idle" | "connected" | "ready";
  active_sessions: AgentSessionDto[];
  total_active: number;
  configured_platforms?: string[];
  historical_clients?: string[];
  has_connected_before?: boolean;
  last_client_name?: string;
  setup_checklist?: {
    connected: boolean;
    instructions_injected: boolean;
    vault_reconciled: boolean;
    tools_ready: boolean;
  };
}

const AGENT_SESSION_STALE_MS = 5 * 60 * 1000;

const AGENT_CLIENT_DISPLAY_NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  claude: "Claude Code",
  "claude-desktop": "Claude Desktop",
  cursor: "Cursor",
  opencode: "OpenCode",
  codex: "Codex",
  windsurf: "Windsurf",
  "github-copilot": "GitHub Copilot",
  github_copilot: "GitHub Copilot",
  "gemini-cli": "Gemini CLI",
  gemini: "Gemini CLI",
  cline: "Cline",
  kilo: "Kilo Code",
  kilocode: "Kilo Code",
  trae: "Trae",
  augment: "Augment",
  kimi: "Kimi CLI",
  crush: "Crush",
  pi: "Pi Agent",
  omp: "Oh My Pi",
};

const SYNTHETIC_AGENT_CLIENTS = new Set([
  "bench",
  "benchmark",
  "test",
  "pytest",
  "vitest",
  "smoke",
  "ci",
  "e2e",
  "probe",
  "unknown",
]);

export function isSyntheticAgentClient(rawName: string): boolean {
  const clean = String(rawName || "")
    .trim()
    .toLowerCase();
  return clean.length < 2 || SYNTHETIC_AGENT_CLIENTS.has(clean);
}

export function formatAgentClientName(rawName: string): string {
  const clean = String(rawName || "").trim();
  if (!clean) return "AI Agent";
  const mapped = AGENT_CLIENT_DISPLAY_NAMES[clean.toLowerCase()];
  return mapped ?? clean;
}

export function resolvePaperForgeHomeDir(homeDir = os.homedir()): string {
  const envHome = process.env.PAPERFORGE_HOME?.trim();
  return envHome || path.join(homeDir, ".paperforge");
}

function normalizeVaultCompare(p: string): string {
  const resolved = path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function parseSessionTimestampMs(ts: unknown): number | null {
  if (typeof ts === "number" && Number.isFinite(ts)) {
    return ts < 1e12 ? ts * 1000 : ts;
  }
  if (typeof ts === "string" && ts.trim()) {
    const parsed = Date.parse(ts);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function isSessionLiveForVault(
  session: AgentSessionDto,
  vaultPath: string | undefined,
  nowMs: number
): boolean {
  if (!session || typeof session !== "object" || !session.session_id) {
    return false;
  }
  const ts =
    parseSessionTimestampMs(session.last_seen_at) ??
    parseSessionTimestampMs(session.connected_at);
  if (ts !== null && nowMs - ts > AGENT_SESSION_STALE_MS) {
    return false;
  }
  const sVault = String(session.vault ?? "").trim();
  if (vaultPath && sVault) {
    return normalizeVaultCompare(sVault) === normalizeVaultCompare(vaultPath);
  }
  return true;
}

function readConfiguredPlatformsFallback(
  pfHome: string,
  vaultPath?: string
): string[] {
  const platforms = new Set<string>();
  try {
    const regFile = path.join(pfHome, "agent-installs.json");
    if (fs.existsSync(regFile)) {
      const parsed = JSON.parse(fs.readFileSync(regFile, "utf-8")) as {
        installs?: Array<{ platform?: unknown; client?: unknown }>;
      };
      if (Array.isArray(parsed?.installs)) {
        for (const item of parsed.installs) {
          const name = String(item?.platform ?? item?.client ?? "").trim();
          if (name) platforms.add(name);
        }
      }
    }
  } catch {
    // Ignore corrupt registry during presence fallback
  }
  if (vaultPath) {
    const checks: Array<{
      rel: string;
      label: string;
      key: "mcp" | "mcpServers";
    }> = [
      { rel: ".mcp.json", label: "claude", key: "mcpServers" },
      { rel: ".cursor/mcp.json", label: "cursor", key: "mcpServers" },
      { rel: "opencode.json", label: "opencode", key: "mcp" },
    ];
    for (const c of checks) {
      try {
        const f = path.join(vaultPath, c.rel);
        if (!fs.existsSync(f)) continue;
        const parsed = JSON.parse(fs.readFileSync(f, "utf-8")) as Record<
          string,
          Record<string, unknown> | undefined
        >;
        if (parsed?.[c.key]?.paperforge) {
          platforms.add(c.label);
        }
      } catch {
        // Ignore malformed local MCP configs
      }
    }
  }
  return Array.from(platforms);
}

function extractSessionList(raw: unknown): AgentSessionDto[] {
  if (Array.isArray(raw)) return raw as AgentSessionDto[];
  if (!raw || typeof raw !== "object") return [];
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.active_sessions)) {
    return obj.active_sessions as AgentSessionDto[];
  }
  if (Array.isArray(obj.sessions)) {
    return obj.sessions as AgentSessionDto[];
  }
  if (
    obj.sessions &&
    typeof obj.sessions === "object" &&
    !Array.isArray(obj.sessions)
  ) {
    return Object.values(obj.sessions as Record<string, AgentSessionDto>);
  }
  return [];
}

export function normalizeAgentPresenceSnapshot(
  raw: unknown,
  vaultPath?: string,
  extraConfiguredPlatforms: string[] = [],
  nowMs = Date.now()
): AgentPresenceSnapshotDto {
  const obj =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const liveSessions = extractSessionList(raw).filter((s) =>
    isSessionLiveForVault(s, vaultPath, nowMs)
  );
  const configuredSet = new Set<string>(extraConfiguredPlatforms);
  if (Array.isArray(obj.configured_platforms)) {
    for (const p of obj.configured_platforms) {
      const s = String(p ?? "").trim();
      if (s) configuredSet.add(s);
    }
  }
  const historicalClients: string[] = [];
  let latestHistClient = "";
  let latestHistSeen = "";
  if (Array.isArray(obj.historical_clients)) {
    for (const rawEntry of obj.historical_clients) {
      if (typeof rawEntry === "string") {
        const s = rawEntry.trim();
        if (s && !isSyntheticAgentClient(s)) {
          historicalClients.push(s);
          if (!latestHistClient) latestHistClient = s;
        }
      } else if (rawEntry && typeof rawEntry === "object") {
        const rec = rawEntry as Record<string, unknown>;
        const cn = String(rec.client_name ?? rec.client ?? "").trim();
        const seen = String(rec.last_seen_at ?? "").trim();
        if (cn && !isSyntheticAgentClient(cn)) {
          historicalClients.push(cn);
          if (!latestHistClient || seen >= latestHistSeen) {
            latestHistClient = cn;
            latestHistSeen = seen;
          }
        }
      }
    }
  }
  for (const h of historicalClients) {
    configuredSet.add(h);
  }
  const rawLastClientName =
    typeof obj.last_client_name === "string" ? obj.last_client_name.trim() : "";
  const lastClientName =
    rawLastClientName && !isSyntheticAgentClient(rawLastClientName)
      ? rawLastClientName
      : latestHistClient;
  const hasConnectedBefore =
    historicalClients.length > 0 ||
    Boolean(lastClientName) ||
    liveSessions.length > 0
      ? typeof obj.has_connected_before === "boolean"
        ? obj.has_connected_before
        : historicalClients.length > 0 || Boolean(lastClientName)
      : false;
  const configuredPlatforms = Array.from(configuredSet);

  const rawChecklist =
    obj.setup_checklist && typeof obj.setup_checklist === "object"
      ? (obj.setup_checklist as Record<string, unknown>)
      : null;

  const connected =
    liveSessions.length > 0 &&
    (rawChecklist
      ? Boolean(rawChecklist.connected)
      : liveSessions.some((s) => s.setup_steps?.connected !== false));
  const instructionsInjected =
    liveSessions.length > 0 &&
    (rawChecklist
      ? Boolean(rawChecklist.instructions_injected)
      : liveSessions.some((s) =>
          Boolean(s.setup_steps?.instructions_injected)
        ));
  const vaultReconciled =
    liveSessions.length > 0 &&
    (rawChecklist
      ? Boolean(rawChecklist.vault_reconciled)
      : liveSessions.some((s) => Boolean(s.setup_steps?.vault_reconciled)));
  const toolsReady =
    liveSessions.length > 0 &&
    (rawChecklist
      ? Boolean(rawChecklist.tools_ready)
      : liveSessions.some(
          (s) => Boolean(s.setup_steps?.skill_ready) || s.status === "ready"
        ));

  let state: AgentPresenceSnapshotDto["state"];
  if (liveSessions.length > 0) {
    const anyReady =
      obj.state === "ready" ||
      liveSessions.some((s) => s.status === "ready") ||
      (connected && instructionsInjected && vaultReconciled && toolsReady);
    state = anyReady ? "ready" : "connected";
  } else if (
    obj.state === "configured_idle" ||
    configuredPlatforms.length > 0
  ) {
    state = "configured_idle";
  } else {
    state = "unconnected";
  }

  return {
    state,
    active_sessions: liveSessions,
    total_active: liveSessions.length,
    configured_platforms: configuredPlatforms,
    historical_clients: historicalClients,
    has_connected_before: hasConnectedBefore,
    last_client_name: lastClientName,
    setup_checklist: {
      connected,
      instructions_injected: instructionsInjected,
      vault_reconciled: vaultReconciled,
      tools_ready: toolsReady,
    },
  };
}

export function readAgentSessionsFallback(
  vaultPath?: string,
  nowMs = Date.now()
): AgentPresenceSnapshotDto {
  const pfHome = resolvePaperForgeHomeDir();
  const configuredPlatforms = readConfiguredPlatformsFallback(
    pfHome,
    vaultPath
  );
  const sessionsFile = path.join(pfHome, "state", "agent-sessions.json");
  if (!fs.existsSync(sessionsFile)) {
    return normalizeAgentPresenceSnapshot(
      {},
      vaultPath,
      configuredPlatforms,
      nowMs
    );
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(sessionsFile, "utf-8"));
    return normalizeAgentPresenceSnapshot(
      parsed,
      vaultPath,
      configuredPlatforms,
      nowMs
    );
  } catch {
    return normalizeAgentPresenceSnapshot(
      {},
      vaultPath,
      configuredPlatforms,
      nowMs
    );
  }
}

const ACTION_AVAILABLE = "available";

function ocrRowsFromPayload(payload: unknown): OcrPaperRow[] {
  if (Array.isArray(payload)) return payload as OcrPaperRow[];
  if (!payload || typeof payload !== "object") return [];
  const object = payload as Record<string, unknown>;
  const data = object.data;
  if (Array.isArray(data)) return data as OcrPaperRow[];
  if (data && typeof data === "object") {
    const rows = (data as Record<string, unknown>).rows;
    if (Array.isArray(rows)) return rows as OcrPaperRow[];
  }
  return Array.isArray(object.rows) ? (object.rows as OcrPaperRow[]) : [];
}

export type OperationLane =
  | "read"
  | "sync"
  | "ocr"
  | "embed"
  | "storage"
  | "runtime"
  | "maintenance";

export function resolveOperationLane(
  operationId: string,
  argv?: readonly string[]
): OperationLane {
  const norm = String(operationId || "")
    .trim()
    .toLowerCase()
    .replace(/^action\./, "");
  const head = String(argv?.[0] || "")
    .trim()
    .toLowerCase();
  if (
    norm === "read" ||
    norm.startsWith("read.") ||
    norm.startsWith("search") ||
    norm.startsWith("retrieve") ||
    norm.startsWith("probe")
  ) {
    return "read";
  }
  if (
    norm.startsWith("ocr.") ||
    norm === "ocr" ||
    norm.startsWith("index.") ||
    head === "ocr"
  ) {
    return "ocr";
  }
  if (norm.startsWith("embed.") || norm === "embed" || head === "embed") {
    return "embed";
  }
  if (
    norm === "sync" ||
    norm.startsWith("sync.") ||
    norm.startsWith("library.") ||
    norm.startsWith("zotero.") ||
    head === "sync"
  ) {
    return "sync";
  }
  if (norm.startsWith("storage.") || head === "storage") {
    return "storage";
  }
  if (
    norm.startsWith("runtime.") ||
    norm === "foundation.setup" ||
    norm.startsWith("setup.") ||
    head === "runtime" ||
    head === "setup"
  ) {
    return "runtime";
  }
  return "maintenance";
}

function invalidationTagsForOperation(
  operationId: string,
  argv?: readonly string[]
): string[] | undefined {
  const lane = resolveOperationLane(operationId, argv);
  switch (lane) {
    case "read":
      return [];
    case "ocr":
      return ["ocr", "library", "search", "probe:ocr", "probe:all"];
    case "embed":
      return ["embed", "memory", "retrieve", "probe:memory", "probe:all"];
    case "sync":
      return ["library", "search", "ocr", "probe:library", "probe:all"];
    case "storage":
      return ["storage", "library", "ocr"];
    case "runtime":
      // Setup / runtime mutations can alter global readiness and action availability
      return undefined;
    case "maintenance":
    default:
      return undefined;
  }
}

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
  globalEpoch: number;
  tags: ReadonlySet<string>;
  tagEpochs: ReadonlyMap<string, number>;
}

interface InFlightRead<T> {
  promise: Promise<T>;
  globalEpoch: number;
  tags: ReadonlySet<string>;
  tagEpochs: ReadonlyMap<string, number>;
}

export interface ActiveOperation {
  operationId: string;
  lane: OperationLane;
  stop: () => void;
  outcome: Promise<LongTaskOutcome>;
}

interface QueuedLaneEntry {
  operationId: string;
  controller: AbortController;
  start: () => void;
  abort: (err: Error) => void;
}

/**
 * Lane-scoped cancellable operation queue.
 * - `"read"` lane tasks execute immediately and concurrently with background
 *   mutating streams (OCR/embed/sync/storage/runtime/maintenance).
 * - Distinct mutating lanes execute concurrently with each other while writes
 *   within the same lane stay strictly serialized and cooperatively cancellable.
 */
export class OperationQueue {
  private readonly _activeByLane = new Map<OperationLane, ActiveOperation>();
  private readonly _activeOrder: OperationLane[] = [];
  private readonly _waitingByLane = new Map<OperationLane, QueuedLaneEntry[]>();

  isAnyActive(): boolean {
    return this._activeByLane.size > 0;
  }

  isLaneActive(lane: OperationLane): boolean {
    return this._activeByLane.has(lane);
  }

  getActiveOperation(lane?: OperationLane): ActiveOperation | null {
    if (lane) {
      return this._activeByLane.get(lane) ?? null;
    }
    for (let i = this._activeOrder.length - 1; i >= 0; i--) {
      const op = this._activeByLane.get(this._activeOrder[i]);
      if (op) return op;
    }
    return null;
  }

  acquireStreamSlot(lane: OperationLane, op: ActiveOperation): void {
    const existing = this._activeByLane.get(lane);
    if (existing) {
      throw new Error(
        `Another operation is already active in lane "${lane}": ${existing.operationId}`
      );
    }
    this._activeByLane.set(lane, op);
    const idx = this._activeOrder.indexOf(lane);
    if (idx >= 0) this._activeOrder.splice(idx, 1);
    this._activeOrder.push(lane);
  }

  releaseStreamSlot(lane: OperationLane, op: ActiveOperation): void {
    if (this._activeByLane.get(lane) !== op) return;
    this._activeByLane.delete(lane);
    const idx = this._activeOrder.indexOf(lane);
    if (idx >= 0) this._activeOrder.splice(idx, 1);
    this._pumpLane(lane);
  }

  /**
   * Enqueue a cancellable async task onto `lane`.
   * - `"read"` lane never blocks on mutating lanes and runs immediately.
   * - Mutating lanes serialize FIFO within the same lane while other lanes run
   *   in parallel. Calling `cancel()` (or aborting `options.signal`) aborts the
   *   active AbortController or drops a queued entry before it starts.
   */
  enqueue<T>(
    lane: OperationLane,
    operationId: string,
    runner: (signal: AbortSignal) => Promise<T>,
    options?: { signal?: AbortSignal }
  ): { promise: Promise<T>; cancel: () => void } {
    const controller = new AbortController();
    const makeAbortErr = () => {
      const err = new Error(`Operation cancelled: ${operationId}`);
      err.name = "AbortError";
      return err;
    };

    if (options?.signal?.aborted) {
      controller.abort();
      return {
        promise: Promise.reject(makeAbortErr()),
        cancel: () => {},
      };
    }

    if (lane === "read") {
      const onExternalAbort = () => controller.abort();
      options?.signal?.addEventListener("abort", onExternalAbort, {
        once: true,
      });
      const promise = Promise.resolve()
        .then(() => runner(controller.signal))
        .finally(() => {
          options?.signal?.removeEventListener("abort", onExternalAbort);
        });
      return {
        promise,
        cancel: () => controller.abort(),
      };
    }

    let resolveOut!: (v: T) => void;
    let rejectOut!: (e: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
      resolveOut = resolve;
      rejectOut = reject;
    });

    let started = false;
    let settled = false;
    let activeHandle: ActiveOperation | null = null;

    const cleanupExternal = () => {
      options?.signal?.removeEventListener("abort", onCancel);
    };

    const start = () => {
      if (settled || controller.signal.aborted) {
        if (!settled) {
          settled = true;
          cleanupExternal();
          rejectOut(makeAbortErr());
        }
        return;
      }
      started = true;
      activeHandle = {
        operationId,
        lane,
        stop: () => controller.abort(),
        outcome: promise.then(
          () => ({ ok: true, exitCode: 0, cancelled: false, events: [] }),
          () => ({
            ok: false,
            exitCode: 1,
            cancelled: controller.signal.aborted,
            events: [],
          })
        ),
      };
      this.acquireStreamSlot(lane, activeHandle);
      void Promise.resolve()
        .then(() => runner(controller.signal))
        .then(
          (val) => {
            if (!settled) {
              settled = true;
              resolveOut(val);
            }
          },
          (err) => {
            if (!settled) {
              settled = true;
              rejectOut(err);
            }
          }
        )
        .finally(() => {
          cleanupExternal();
          if (activeHandle) {
            this.releaseStreamSlot(lane, activeHandle);
          }
        });
    };

    const entry: QueuedLaneEntry = {
      operationId,
      controller,
      start,
      abort: (err: Error) => {
        if (settled) return;
        settled = true;
        cleanupExternal();
        rejectOut(err);
      },
    };

    const onCancel = () => {
      controller.abort();
      if (!started) {
        const list = this._waitingByLane.get(lane);
        if (list) {
          const i = list.indexOf(entry);
          if (i >= 0) list.splice(i, 1);
          if (list.length === 0) this._waitingByLane.delete(lane);
        }
        entry.abort(makeAbortErr());
      }
    };

    options?.signal?.addEventListener("abort", onCancel, { once: true });

    if (!this._activeByLane.has(lane)) {
      start();
    } else {
      let list = this._waitingByLane.get(lane);
      if (!list) {
        list = [];
        this._waitingByLane.set(lane, list);
      }
      list.push(entry);
    }

    return { promise, cancel: onCancel };
  }

  cancelLane(lane: OperationLane): boolean {
    let cancelledAny = false;
    const queued = this._waitingByLane.get(lane);
    if (queued && queued.length > 0) {
      this._waitingByLane.delete(lane);
      for (const entry of queued) {
        cancelledAny = true;
        entry.controller.abort();
        const err = new Error(`Operation cancelled: ${entry.operationId}`);
        err.name = "AbortError";
        entry.abort(err);
      }
    }
    const active = this._activeByLane.get(lane);
    if (active) {
      cancelledAny = true;
      active.stop();
    }
    return cancelledAny;
  }

  cancelAll(): void {
    const lanes = new Set<OperationLane>([
      ...this._activeByLane.keys(),
      ...this._waitingByLane.keys(),
    ]);
    for (const lane of lanes) {
      this.cancelLane(lane);
    }
  }

  private _pumpLane(lane: OperationLane): void {
    if (this._activeByLane.has(lane)) return;
    const list = this._waitingByLane.get(lane);
    if (!list || list.length === 0) return;
    const next = list.shift()!;
    if (list.length === 0) this._waitingByLane.delete(lane);
    next.start();
  }
}

export interface SetupArgs {
  systemDir?: string;
  resourcesDir?: string;
  literatureDir?: string;
  baseDir?: string;
  zoteroData?: string;
  zoteroSelectedCollections?: string[];
  agent?: string;
  skipChecks?: boolean;
  modular?: boolean;
  headless?: boolean;
}
export interface SearchOptions {
  limit?: number;
}

export interface RetrieveOptions {
  limit?: number;
  offset?: number;
  deep?: boolean;
  paper?: string;
  domain?: string;
  expand?: boolean;
  evidenceType?: "all" | "body" | "object";
  signal?: AbortSignal;
}

export interface LocalEmbedStatusDto {
  enabled: boolean;
  provider_type: string;
  status: "not_installed" | "downloading" | "ready" | "error";
  model_ready?: boolean;
  model_id: string;
  model_dir?: string;
  total_bytes: number;
  downloaded_bytes: number;
  progress_pct: number;
  active_ep: string;
  active_job_kind?: string;
  active_job_id?: string;
  deferred_for_ocr?: boolean;
  active_ocr_kind?: string;
  pause_reason?: string;
  download_interrupted?: boolean;
  has_indexable_content?: boolean;
  build_current?: number;
  build_total?: number;
  paused?: boolean;
  ocr_done?: number;
  embedded_papers?: number;
  pending_papers?: number;
  is_model_switch?: boolean;
  is_fast_engine?: boolean;
  is_legacy_local_model?: boolean;
  shadow_matches_config?: boolean;
  shadow_current?: number;
  shadow_total?: number;
  external_build_pid?: number;
  stored_endpoint?: string;
  needs_manual_rebuild?: boolean;
  estimated_minutes?: number;
  reranker_ready?: boolean;
  error: string;
}

export type EvidenceLocalizationTier =
  | "L3_exact"
  | "L2_page"
  | "L1_section"
  | "L0_unresolved";

export type EvidenceType = "body" | "figure" | "table" | "object";

export interface EvidencePdfAnchorDto {
  status: string;
  page: number | null;
  rects: number[][];
  grounding_tier: string;
  anchor_id: string;
  confidence: number;
}

export interface EvidenceRetrievalScoresDto {
  final_score: number;
  rrf_score: number;
  bm25_score: number;
  vec_score: number;
  body_vec_score: number;
  object_vec_score: number;
  channels: string[];
  query_intent: string;
}

export interface EvidenceQualityStatusDto {
  structure_status: string;
  asset_status: string;
  grounding_status: string;
  localization_tier: EvidenceLocalizationTier;
  quality_hints: string[];
}

/** Capability facts reported by the runtime that actually served a retrieve.
 * `runtime` is absent on pre-2.0.37 runtimes; absence is treated as
 * unsupported (not a normal zero-result search). */
export interface RetrievalCoverageDto {
  totalPapers: number;
  ocrIndexedPapers: number;
  vectorIndexedPapers: number;
  unindexedPapers: number;
  complete: boolean;
}

export interface RetrievalMetaDto {
  runtimeVersion?: string;
  crosslingualRetrieval: boolean;
  crosslingualEffective?: boolean;
  degraded: boolean;
  degradedReason?: string;
  coverage?: RetrievalCoverageDto;
}

export function parseRetrievalMeta(raw: unknown): RetrievalMetaDto {
  const obj =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const runtime =
    obj.runtime && typeof obj.runtime === "object"
      ? (obj.runtime as Record<string, unknown>)
      : null;
  const caps =
    runtime?.capabilities &&
    typeof runtime.capabilities === "object" &&
    !Array.isArray(runtime.capabilities)
      ? (runtime.capabilities as Record<string, unknown>)
      : null;
  const route =
    obj.route_explanation && typeof obj.route_explanation === "object"
      ? (obj.route_explanation as Record<string, unknown>)
      : null;
  const modeStr = String(
    obj.mode_effective ?? obj.mode ?? route?.mode_effective ?? route?.mode ?? ""
  ).toLowerCase();
  const isFtsFallback =
    obj.fallback === true ||
    route?.fallback === true ||
    modeStr === "fts_fallback" ||
    modeStr === "bm25";
  const reason = route?.degraded_reason ?? obj.degraded_reason;
  const trimmedReason =
    typeof reason === "string" && reason.trim()
      ? reason.trim()
      : isFtsFallback
        ? "fts_fallback"
        : undefined;
  const degraded = route?.degraded === true || isFtsFallback;
  const crosslingualRetrieval =
    !isFtsFallback && caps?.crosslingual_retrieval === true;
  const crosslingualEffective =
    typeof route?.crosslingual_effective === "boolean"
      ? route.crosslingual_effective
      : !degraded && crosslingualRetrieval;
  let coverage: RetrievalCoverageDto | undefined;
  const covRaw =
    obj.coverage &&
    typeof obj.coverage === "object" &&
    !Array.isArray(obj.coverage)
      ? (obj.coverage as Record<string, unknown>)
      : null;
  if (
    covRaw &&
    typeof covRaw.total_papers === "number" &&
    Number.isFinite(covRaw.total_papers) &&
    covRaw.total_papers >= 0
  ) {
    const totalPapers = Math.trunc(covRaw.total_papers);
    const ocrIndexedPapers =
      typeof covRaw.ocr_indexed_papers === "number" &&
      Number.isFinite(covRaw.ocr_indexed_papers)
        ? Math.max(0, Math.trunc(covRaw.ocr_indexed_papers))
        : 0;
    const vectorIndexedPapers =
      typeof covRaw.vector_indexed_papers === "number" &&
      Number.isFinite(covRaw.vector_indexed_papers)
        ? Math.max(0, Math.trunc(covRaw.vector_indexed_papers))
        : 0;
    const unindexedPapers =
      typeof covRaw.unindexed_papers === "number" &&
      Number.isFinite(covRaw.unindexed_papers)
        ? Math.max(0, Math.trunc(covRaw.unindexed_papers))
        : Math.max(0, totalPapers - ocrIndexedPapers);
    const complete =
      typeof covRaw.complete === "boolean"
        ? covRaw.complete
        : totalPapers === 0 || unindexedPapers === 0;
    coverage = {
      totalPapers,
      ocrIndexedPapers,
      vectorIndexedPapers,
      unindexedPapers,
      complete,
    };
  }
  return {
    runtimeVersion:
      typeof runtime?.package_version === "string" && runtime.package_version
        ? runtime.package_version
        : typeof obj.version === "string" && obj.version && runtime !== null
          ? obj.version
          : undefined,
    crosslingualRetrieval,
    crosslingualEffective,
    degraded,
    degradedReason: trimmedReason,
    coverage,
  };
}

export interface EvidenceResultDto extends SearchResult {
  paper_id?: string;
  zotero_key?: string;
  unit_id?: string;
  evidence_type?: EvidenceType;
  title?: string;
  first_author?: string;
  year?: string | number;
  journal?: string;
  domain?: string;
  text?: string;
  caption_text?: string;
  object_label?: string;
  section_title?: string;
  heading?: string;
  structure_path?: string[];
  page_span?: number[];
  source_block_ids?: string[];
  pdf_anchor?: EvidencePdfAnchorDto;
  retrieval_scores?: EvidenceRetrievalScoresDto;
  status?: EvidenceQualityStatusDto;
  bridge_role?: string;
  score?: number;
  main_note_path?: string;
  note_path?: string;
  has_pdf?: boolean;
}

export interface RelatedPaperSignalDto {
  semantic: number;
  lexical: number;
  citation: number;
  citation_confidence?: string;
  cites_center: boolean;
  cited_by_center: boolean;
  metadata: number;
}

export interface RelatedPaperDto {
  zotero_key: string;
  citation_key: string;
  title: string;
  year?: number | string | null;
  journal?: string;
  first_author?: string;
  doi?: string;
  domain?: string;
  score: number;
  primary_type: string;
  relation_types: string[];
  signals: RelatedPaperSignalDto;
  asset_status: string;
  bridge_evidence: EvidenceResultDto[];
}

export interface RelationGraphNodeDto {
  id: string;
  zotero_key: string;
  citation_key: string;
  title: string;
  year?: number | string | null;
  journal?: string;
  first_author?: string;
  domain?: string;
  is_center: boolean;
  score: number;
  primary_type?: string;
  relation_types?: string[];
}

export interface RelationGraphEdgeDto {
  source: string;
  target: string;
  weight: number;
  primary_type: string;
  types: string[];
  cites_center: boolean;
  cited_by_center: boolean;
}

export interface RelatedPapersResponseDto {
  center: RelationGraphNodeDto;
  related: RelatedPaperDto[];
  graph: {
    nodes: RelationGraphNodeDto[];
    edges: RelationGraphEdgeDto[];
  };
  summary: {
    mode: string;
    candidate_count: number;
    returned_count: number;
    citation_edges: number;
    semantic_edges: number;
  };
}

export interface RelatedPapersOptions {
  limit?: number;
  minScore?: number;
  mode?: "hybrid" | "bm25";
  includeEvidence?: boolean;
}

/** Machine fields a structured PFResult rejection carries on its Error.
 * Only the backend `error.code` and PFResult `data` (e.g. vector_state) —
 * never argv/stdout/stderr/query/text. Narrow with `in` before reading. */
export interface PfRejectionExtras {
  code?: unknown;
  data?: unknown;
  stdout?: unknown;
  exitCode?: unknown;
}

/** Real exit code from a transport rejection: rc0 authority rejection is
 * exit=0, a failed process carries its rc. Never parsed from user text. */
function transportExitCode(transportError: unknown): number | null {
  if (
    transportError !== null &&
    typeof transportError === "object" &&
    "exitCode" in transportError
  ) {
    const rc: unknown = transportError.exitCode;
    if (typeof rc === "number") return rc;
  }
  return transportError === null ? 0 : null;
}
export interface SearchResult {
  [key: string]: unknown;
}

export function unwrapMatches(raw: unknown): SearchResult[] {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!parsed || typeof parsed !== "object") return [];
  const obj = parsed as Record<string, unknown>;
  if (obj.data && typeof obj.data === "object") {
    const d = obj.data as Record<string, unknown>;
    if (Array.isArray(d.matches)) return d.matches as SearchResult[];
    if (Array.isArray(d.results)) return d.results as SearchResult[];
  }
  if (Array.isArray(obj.matches)) return obj.matches as SearchResult[];
  if (Array.isArray(obj.results)) return obj.results as SearchResult[];
  if (Array.isArray(parsed)) return parsed as SearchResult[];
  return [];
}
const MAX_CACHE_ENTRIES = 256;

export class PaperForgeClient {
  private readonly _transport: Transport;
  private readonly _vaultPath: string;
  private readonly _clock: () => number;

  private _epoch = 0;
  private _globalEpoch = 0;
  private _daemonSeq = 0;
  private _daemonEventUnsub?: () => void;
  private readonly _tagEpochs = new Map<string, number>();
  private readonly _cache = new Map<string, CacheEntry<unknown>>();
  private readonly _inFlightReads = new Map<string, InFlightRead<unknown>>();

  readonly operationQueue = new OperationQueue();
  private _lastRetrievalMeta: RetrievalMetaDto | null = null;
  private _lastVaultHealthError: { code?: string; message: string } | null =
    null;

  private readonly _syncBlockReason?: () => string | null;

  constructor(options: PaperForgeClientOptions) {
    this._transport = options.transport;
    this._vaultPath = options.vaultPath?.trim() || "";
    this._syncBlockReason = options.syncBlockReason;
    this._clock = options.clock ?? Date.now;
    if (typeof this._transport.onDaemonEvent === "function") {
      const unsub = this._transport.onDaemonEvent((ev) => {
        this._handleDaemonPushEvent(ev);
      });
      if (typeof unsub === "function") {
        this._daemonEventUnsub = unsub;
      }
    }
  }

  /** Cleanly detach daemon push listeners owned by this client instance. */
  dispose(): void {
    if (this._daemonEventUnsub) {
      this._daemonEventUnsub();
      this._daemonEventUnsub = undefined;
    }
  }

  /** Last observed daemon push sequence number (0 if none received yet). */
  getDaemonSeq(): number {
    return this._daemonSeq;
  }

  /** Explicitly invalidate read caches on host `paperforge:state-changed` events. */
  notifyStateChanged(tags?: readonly string[]): void {
    if (tags && tags.length > 0) {
      this.invalidateTags(tags);
      return;
    }
    this.invalidateTags([
      "library",
      "org",
      "storage",
      "health",
      "memory",
      "ocr",
      "config",
    ]);
  }

  private _handleDaemonPushEvent(ev: DaemonPushEvent): void {
    if (!ev || typeof ev !== "object") return;
    if (typeof ev.seq === "number" && ev.seq > this._daemonSeq) {
      this._daemonSeq = ev.seq;
    }
    const name = ev.event;
    if (name === "daemon.disconnected") {
      this.invalidateCache();
      return;
    }
    if (name === "daemon.connected") {
      this.invalidateTags(["daemon"]);
      return;
    }
    if (name === "config.changed") {
      this.invalidateTags(["config", "library", "storage", "health"]);
      return;
    }
    if (name === "org.changed") {
      this.invalidateTags(["org", "library"]);
      return;
    }
    if (
      name === "library.changed" ||
      name === "vault.changed" ||
      name === "state.changed" ||
      name === "paperforge:state-changed"
    ) {
      this.invalidateTags([
        "library",
        "org",
        "storage",
        "health",
        "memory",
        "ocr",
      ]);
      return;
    }
    if (name === "index.changed" || name === "embed.changed") {
      this.invalidateTags(["library", "embed", "memory", "retrieve"]);
      return;
    }
    if (name === "task.updated") {
      const status = typeof ev.data?.status === "string" ? ev.data.status : "";
      if (
        status === "succeeded" ||
        status === "failed" ||
        status === "cancelled"
      ) {
        this.invalidateTags([
          "daemon",
          "library",
          "storage",
          "health",
          "ocr",
          "org",
          "memory",
        ]);
      }
    }
  }

  // ── Cache & Epoch Management ──────────────────────────────────────────────

  /** Current generation epoch. Incremented on every mutation. */
  getEpoch(): number {
    return this._epoch;
  }

  private _tagsMatch(
    entryTags: ReadonlySet<string>,
    targetTags: ReadonlySet<string>
  ): boolean {
    for (const tag of targetTags) {
      if (entryTags.has(tag)) return true;
    }
    return false;
  }

  private _isEntryFresh(
    globalEpoch: number,
    tagEpochs: ReadonlyMap<string, number>
  ): boolean {
    if (globalEpoch !== this._globalEpoch) return false;
    for (const [tag, ver] of tagEpochs.entries()) {
      if ((this._tagEpochs.get(tag) ?? 0) !== ver) return false;
    }
    return true;
  }

  /**
   * Invalidate memory cache and advance epoch to discard stale in-flight reads.
   * When `tags` is provided and non-empty, performs tag-scoped invalidation so
   * unrelated expensive caches (e.g. 25–145s `probe:*` and `action:list`) stay
   * warm. When omitted, clears the entire cache.
   */
  invalidateCache(tags?: readonly string[]): void {
    this._epoch++;
    if (!tags || tags.length === 0) {
      this._globalEpoch++;
      this._cache.clear();
      this._inFlightReads.clear();
      return;
    }
    const targetTags = new Set(
      tags.map((t) => String(t || "").trim()).filter(Boolean)
    );
    if (targetTags.size === 0) return;
    for (const tag of targetTags) {
      this._tagEpochs.set(tag, (this._tagEpochs.get(tag) ?? 0) + 1);
    }
    for (const [key, entry] of [...this._cache.entries()]) {
      if (this._tagsMatch(entry.tags, targetTags)) {
        this._cache.delete(key);
      }
    }
    for (const [key, entry] of [...this._inFlightReads.entries()]) {
      if (this._tagsMatch(entry.tags, targetTags)) {
        this._inFlightReads.delete(key);
      }
    }
  }

  /** Tag-scoped cache invalidation helper (never nukes unrelated probe caches). */
  invalidateTags(tags: readonly string[]): void {
    this.invalidateCache(tags);
  }

  /** Evict cached reads scoped to a single paper without clearing global probes. */
  invalidatePaperScope(paperKey: string): void {
    const clean = paperKey.trim();
    if (!clean) {
      this.invalidateCache();
      return;
    }
    this._epoch++;
    const paperTag = `paper:${clean}`;
    this._tagEpochs.set(paperTag, (this._tagEpochs.get(paperTag) ?? 0) + 1);
    const candidates = new Set<string>([
      `paper-status:${clean}`,
      `paper-context:${clean}`,
    ]);
    for (const [key, entry] of [...this._cache.entries()]) {
      if (
        candidates.has(key) ||
        key.includes(`:${clean}:`) ||
        entry.tags.has(paperTag)
      ) {
        this._cache.delete(key);
      }
    }
    for (const [key, entry] of [...this._inFlightReads.entries()]) {
      if (
        candidates.has(key) ||
        key.includes(`:${clean}:`) ||
        entry.tags.has(paperTag)
      ) {
        this._inFlightReads.delete(key);
      }
    }
  }

  /**
   * Internal cached read engine:
   * 1. Returns fresh cached value if global + tag epochs match and not expired.
   * 2. Merges concurrent in-flight reads for the same key and epoch snapshot.
   * 3. Anti-resurrection guard: discards late reads that cross a matching epoch boundary.
   * 4. Bounded LRU eviction (MAX_CACHE_ENTRIES) prevents unbounded Map growth.
   */
  private async _cachedRead<T>(
    key: string,
    ttlMs: number,
    fetcher: () => Promise<T>,
    tags: readonly string[] = [],
    shouldCache?: (data: T) => boolean
  ): Promise<T> {
    const now = this._clock();

    // 1. Check memory cache
    const cached = this._cache.get(key) as CacheEntry<T> | undefined;
    if (
      cached &&
      cached.expiresAt > now &&
      this._isEntryFresh(cached.globalEpoch, cached.tagEpochs)
    ) {
      // Refresh LRU position on hit
      this._cache.delete(key);
      this._cache.set(key, cached);
      return cached.data;
    }
    if (cached) {
      this._cache.delete(key);
    }

    // 2. Check in-flight read
    const inFlight = this._inFlightReads.get(key) as
      | InFlightRead<T>
      | undefined;
    if (
      inFlight &&
      this._isEntryFresh(inFlight.globalEpoch, inFlight.tagEpochs)
    ) {
      return inFlight.promise;
    }

    // 3. Initiate fresh read tagged with global + per-tag epoch snapshot
    const reqGlobalEpoch = this._globalEpoch;
    const tagSet = new Set<string>(tags.filter(Boolean));
    const reqTagEpochs = new Map<string, number>();
    for (const tag of tagSet) {
      reqTagEpochs.set(tag, this._tagEpochs.get(tag) ?? 0);
    }
    let inFlightEntry: InFlightRead<T> | undefined = undefined;
    const promise = (async (): Promise<T> => {
      try {
        const data = await fetcher();
        // Anti-resurrection guard: only cache if neither global nor any matching tag mutated during fetch
        if (
          this._isEntryFresh(reqGlobalEpoch, reqTagEpochs) &&
          (!shouldCache || shouldCache(data))
        ) {
          if (this._cache.size >= MAX_CACHE_ENTRIES && !this._cache.has(key)) {
            const oldestKey = this._cache.keys().next().value;
            if (oldestKey !== undefined) this._cache.delete(oldestKey);
          }
          this._cache.set(key, {
            data,
            expiresAt: this._clock() + ttlMs,
            globalEpoch: reqGlobalEpoch,
            tags: tagSet,
            tagEpochs: reqTagEpochs,
          });
        }
        return data;
      } finally {
        if (inFlightEntry && this._inFlightReads.get(key) === inFlightEntry) {
          this._inFlightReads.delete(key);
        }
      }
    })();

    inFlightEntry = {
      promise,
      globalEpoch: reqGlobalEpoch,
      tags: tagSet,
      tagEpochs: reqTagEpochs,
    };
    this._inFlightReads.set(key, inFlightEntry);
    return promise;
  }

  // ── Lane-Scoped OperationQueue & Execution Ownership ──────────────────────

  /** Whether this client currently owns an active streaming operation (optionally scoped to a lane). */
  isOperationActive(lane?: OperationLane): boolean {
    return lane
      ? this.operationQueue.isLaneActive(lane)
      : this.operationQueue.isAnyActive();
  }

  /** Whether a specific resource lane is currently busy. */
  isLaneActive(lane: OperationLane): boolean {
    return this.operationQueue.isLaneActive(lane);
  }

  /** Last completed streamed operation (child stderr/exit code/events), for
   * failure diagnostics. Null until the first streamed operation finishes.
   * The CLI's job files are the durable record; this is the process view. */
  lastStreamDiagnostics: StreamDiagnostics | null = null;

  private _rpcSeq = 0;

  private _nextRpcReqId(): string {
    this._rpcSeq += 1;
    return `rpc_${Date.now().toString(36)}_${this._rpcSeq}`;
  }

  /** Operation ID of the most recently started active long task, or null if idle. */
  get activeOperationId(): string | null {
    return this.operationQueue.getActiveOperation()?.operationId ?? null;
  }

  /** Send cooperative cancellation signal to a specific lane or all active operations. */
  cancelActiveOperation(lane?: OperationLane): void {
    if (lane) {
      this.operationQueue.cancelLane(lane);
    } else {
      this.operationQueue.cancelAll();
    }
  }

  /**
   * Enqueue a cancellable operation on a resource lane. Interactive `"read"`
   * operations run concurrently with active background OCR/embed streams,
   * while writes within the same mutating lane serialize FIFO.
   */
  enqueueLaneOperation<T>(
    lane: OperationLane,
    operationId: string,
    runner: (signal: AbortSignal) => Promise<T>,
    options?: { signal?: AbortSignal }
  ): { promise: Promise<T>; cancel: () => void } {
    return this.operationQueue.enqueue(lane, operationId, runner, options);
  }

  /**
   * Start a long-running streaming operation scoped to its resource lane.
   * Same-lane contention is rejected; distinct lanes & interactive reads run
   * concurrently. Slot releases deterministically on all terminal states.
   */
  streamOperation(
    operationId: string,
    argv: string[],
    options?: StreamOptions & { lane?: OperationLane }
  ): StreamHandle {
    const lane = options?.lane ?? resolveOperationLane(operationId, argv);
    if (this.operationQueue.isLaneActive(lane)) {
      const existing = this.operationQueue.getActiveOperation(lane);
      throw new Error(
        `Another operation is already active in lane "${lane}": ${existing?.operationId ?? lane}`
      );
    }

    const rawHandle = this._transport.stream(argv, options);

    const streamStartedAt = Date.now();
    traceRecord({
      ts: Date.now(),
      kind: "stream",
      op: `${operationId} ${commandIdentity(argv)}`,
      ok: undefined,
      epoch: this._epoch,
      detail: `start lane=${lane}`,
    });

    let activeEntry!: ActiveOperation;
    const wrappedOutcome = (async (): Promise<LongTaskOutcome> => {
      try {
        const outcome = await rawHandle.outcome;
        this.lastStreamDiagnostics = {
          operationId,
          argv,
          ok: outcome.ok,
          exitCode: outcome.exitCode,
          cancelled: outcome.cancelled,
          protocolFailure: outcome.protocolFailure,
          stderr: outcome.stderr ?? "",
          eventCount: outcome.events.length,
          lastEvent: outcome.events[outcome.events.length - 1] ?? null,
          finishedAt: Date.now(),
        };
        traceRecord({
          ts: Date.now(),
          kind: "stream",
          op: `${operationId} ${commandIdentity(argv)}`,
          ok: outcome.ok,
          ms: Date.now() - streamStartedAt,
          epoch: this._epoch,
          code: outcome.cancelled
            ? "cancelled"
            : outcome.protocolFailure
              ? "protocol_failure"
              : undefined,
          detail: `exit=${outcome.exitCode} events=${outcome.events.length}`,
        });
        if (!outcome.ok && !outcome.cancelled) {
          traceConsoleError({
            op: `${operationId} ${commandIdentity(argv)}`,
            stage: "stream",
            code: outcome.protocolFailure
              ? "protocol_failure"
              : "backend_error",
            exitCode: outcome.exitCode,
          });
        }
        return outcome;
      } catch (err: unknown) {
        const code = rejectionCode(err) ?? "transport_error";
        this.lastStreamDiagnostics = {
          operationId,
          argv,
          ok: false,
          exitCode: null,
          cancelled: false,
          protocolFailure:
            err instanceof Error ? err.message : String(err ?? "unknown"),
          stderr: "",
          eventCount: 0,
          lastEvent: null,
          finishedAt: Date.now(),
        };
        traceRecord({
          ts: Date.now(),
          kind: "stream",
          op: `${operationId} ${commandIdentity(argv)}`,
          ok: false,
          ms: Date.now() - streamStartedAt,
          epoch: this._epoch,
          code,
          detail: "exit=? events=0",
        });
        traceConsoleError({
          op: `${operationId} ${commandIdentity(argv)}`,
          stage: "stream",
          code,
          exitCode: null,
        });
        throw err;
      } finally {
        // Deterministic lane release across all outcomes!
        this.operationQueue.releaseStreamSlot(lane, activeEntry);
        // Tag-scoped cache invalidation so unrelated probe caches stay warm
        const tags = invalidationTagsForOperation(operationId, argv);
        if (tags === undefined) {
          this.invalidateCache();
        } else if (tags.length > 0) {
          this.invalidateCache(tags);
        }
      }
    })();

    activeEntry = {
      operationId,
      lane,
      stop: rawHandle.stop,
      outcome: wrappedOutcome,
    };
    this.operationQueue.acquireStreamSlot(lane, activeEntry);

    return {
      // Return rawHandle.events directly (eliminates redundant second AsyncEventQueue copy)
      events: rawHandle.events,
      stop: rawHandle.stop,
      outcome: wrappedOutcome,
    };
  }

  // ── 1. Observation Contract (probe) ───────────────────────────────────────

  async probe(
    module: string,
    options?: {
      expectedVersion?: string;
      minEngineVersion?: string;
      lastOperationExitCode?: number;
    }
  ): Promise<ProbeEnvelope> {
    const extraArgs: string[] = [];
    if (options?.expectedVersion) {
      extraArgs.push("--expected-version", options.expectedVersion);
    }
    if (options?.minEngineVersion) {
      extraArgs.push("--min-engine-version", options.minEngineVersion);
    }
    if (
      options?.lastOperationExitCode != null &&
      options.lastOperationExitCode !== 0
    ) {
      extraArgs.push(
        "--last-operation-exit-code",
        String(options.lastOperationExitCode)
      );
    }
    const cacheKey = `probe:${module}:${options?.expectedVersion ?? ""}:${options?.minEngineVersion ?? ""}:${options?.lastOperationExitCode ?? ""}`;
    return this._cachedRead(
      cacheKey,
      60000,
      async () => {
        return this._executePfResult<ProbeEnvelope>(
          ["probe", module, "--json", ...extraArgs],
          // A module probe walks every paper's lineage (measured: 25s on a
          // 969-paper vault, plus cold-import cost on the first run after an
          // install) — the 120s default reported a false failure there.
          { timeoutMs: 300000 }
        );
      },
      ["probe", `probe:${module}`]
    );
  }

  async probeAll(options?: {
    expectedVersion?: string;
    minEngineVersion?: string;
  }): Promise<ProbeAllEnvelope> {
    const extraArgs: string[] = [];
    if (options?.expectedVersion) {
      extraArgs.push("--expected-version", options.expectedVersion);
    }
    if (options?.minEngineVersion) {
      extraArgs.push("--min-engine-version", options.minEngineVersion);
    }
    const cacheKey = `probe:all:${options?.expectedVersion ?? ""}:${options?.minEngineVersion ?? ""}`;
    return this._cachedRead(
      cacheKey,
      60000,
      async () => {
        return this._executePfResult<ProbeAllEnvelope>(
          ["probe", "all", "--json", ...extraArgs],
          // `probe all` walks every module's lineage in one process.  Measured
          // 145s on a 969-paper vault with a fresh venv (bytecode compilation
          // dominates), so the old 120s default reported a false "检测失败"
          // for every module — the module probe got this budget already.
          { timeoutMs: 300000 }
        );
      },
      ["probe", "probe:all"]
    );
  }
  /** Read managed runtime health without resolving or reading a Vault.
   *
   * One retry: the first status call after a fresh publish can fail on a cold
   * venv (bytecode compilation, an antivirus scan), and painting a working
   * runtime as broken is worse than a 500 ms delay.
   */
  async runtimeStatus(
    expectedVersion: string,
    options?: { minEngineVersion?: string }
  ): Promise<RuntimeStatus> {
    const argv = [
      "runtime",
      "status",
      "--expected-version",
      expectedVersion,
      ...(options?.minEngineVersion
        ? ["--min-engine-version", options.minEngineVersion]
        : []),
      "--json",
    ];
    try {
      return JSON.parse(
        await this._executeRaw(argv, { timeoutMs: 30000 })
      ) as RuntimeStatus;
    } catch (first) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      try {
        return JSON.parse(
          await this._executeRaw(argv, { timeoutMs: 30000 })
        ) as RuntimeStatus;
      } catch {
        throw first;
      }
    }
  }

  async reconcile(
    scope: "all" | "papers" = "all",
    keys?: string[]
  ): Promise<Record<string, unknown>> {
    const keyPart = keys ? [...keys].sort().join(",") : "";
    return this._cachedRead(
      `reconcile:${scope}:${keyPart}`,
      10000,
      async () => {
        const argv = ["reconcile", "--scope", scope];
        for (const k of keys ?? []) {
          argv.push("--key", k);
        }
        argv.push("--json");
        const raw = await this._executeRaw(argv);
        return JSON.parse(raw);
      },
      ["reconcile", "probe", ...(keys ?? []).map((k) => `paper:${k}`)]
    );
  }

  // ── 3. Policy & Action Contract (action registry) ─────────────────────────

  /**
   * Execute a command expecting a PFResult envelope and unwrap data.
   */
  /** EVERY backend exec funnels through here — one trace point that sees
   * all frontend↔backend traffic (metadata only; see client/trace.ts). */
  private async _executeRaw(
    argv: string[],
    options?: ExecuteOptions
  ): Promise<string> {
    const startedAt = Date.now();
    const op = commandIdentity(argv);
    try {
      const raw = await this._transport.execute(argv, options);
      traceRecord({
        ts: Date.now(),
        kind: "exec",
        op,
        ok: true,
        ms: Date.now() - startedAt,
        epoch: this._epoch,
      });
      // Backend phase timing (sync attaches data.timing): surface WHERE the
      // time went, not just the round trip. Parsed only while tracing.
      if (isTraceEnabled()) {
        try {
          const timing = (
            JSON.parse(raw) as { data?: { timing?: Record<string, number> } }
          )?.data?.timing;
          if (timing && typeof timing === "object") {
            const compact = Object.entries(timing)
              .map(
                ([k, v]) =>
                  `${k.replace(/^sync\./, "")}=${Math.round(Number(v))}ms`
              )
              .join(" ");
            traceRecord({
              ts: Date.now(),
              kind: "exec",
              op: `${op} timing`,
              detail: compact.slice(0, 400),
            });
          }
        } catch {
          // stdout was not JSON (text mode) — nothing to surface.
        }
      }
      return raw;
    } catch (err: unknown) {
      const exitOf: unknown =
        err !== null && typeof err === "object" && "exitCode" in err
          ? err.exitCode
          : undefined;
      const exitCode = typeof exitOf === "number" ? exitOf : undefined;
      const codeOf: unknown =
        err !== null && typeof err === "object" && "code" in err
          ? err.code
          : undefined;
      traceRecord({
        ts: Date.now(),
        kind: "exec",
        op,
        ok: false,
        ms: Date.now() - startedAt,
        epoch: this._epoch,
        code:
          typeof codeOf === "string"
            ? codeOf
            : exitCode != null
              ? `rc${exitCode}`
              : "transport_error",
      });
      throw err;
    }
  }

  private async _executePfResult<T>(
    argv: string[],
    options?: ExecuteOptions,
    unwrapData = true
  ): Promise<T> {
    // Layer split: the Transport owns process/exit semantics (rejects
    // non-zero exits), this client owns PFResult machine-protocol
    // semantics. The Python config contract emits a STRUCTURED ok:false
    // PFResult on stdout together with rc=1/2 — so on a transport
    // rejection, recover the authority reason from err.stdout instead of
    // losing it to a generic "exit code 1" error (legacy config-client
    // behavior, preserved here).
    const startedAt = Date.now();
    const op = commandIdentity(argv);
    let raw: string;
    let transportError: unknown = null;
    try {
      raw = await this._executeRaw(argv, options);
    } catch (err: unknown) {
      const outOf: unknown =
        err instanceof Error && "stdout" in err ? err.stdout : null;
      const stdout = typeof outOf === "string" ? outOf : null;
      if (stdout === null || !stdout.trim()) {
        const code =
          err !== null &&
          typeof err === "object" &&
          "code" in err &&
          typeof err.code === "string"
            ? err.code
            : "transport_error";
        traceConsoleError({
          op,
          stage: "process",
          code,
          exitCode: transportExitCode(err),
        });
        throw err;
      }
      transportError = err;
      raw = stdout;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      // No valid authority payload: report the process failure only once.
      if (transportError) {
        traceConsoleError({
          op,
          stage: "process",
          code: "transport_error",
          exitCode: transportExitCode(transportError),
        });
        throw transportError;
      }
      traceRecord({
        ts: Date.now(),
        kind: "error",
        op,
        ok: false,
        ms: Date.now() - startedAt,
        epoch: this._epoch,
        code: "protocol_error",
      });
      traceConsoleError({
        op,
        stage: "protocol",
        code: "protocol_error",
        exitCode: 0,
      });
      throw new Error("Failed to parse PFResult JSON");
    }
    // PFResult recognition MUST catch ok:false even when `data` is absent
    // (bare rejection without a data key still carries code/message).
    if (parsed && typeof parsed === "object" && "ok" in parsed) {
      const envelope: { ok?: unknown; error?: unknown; data?: unknown } =
        parsed;
      const errCode: unknown =
        envelope.error !== null &&
        typeof envelope.error === "object" &&
        "code" in envelope.error
          ? envelope.error.code
          : undefined;
      const errMsg: unknown =
        envelope.error !== null &&
        typeof envelope.error === "object" &&
        "message" in envelope.error
          ? envelope.error.message
          : undefined;
      // Fail closed: a structured ok:false PFResult is an authority
      // rejection, never a null payload.
      if (envelope.ok === false) {
        const code = String(errCode || "backend_error");
        traceRecord({
          ts: Date.now(),
          kind: "error",
          op,
          ok: false,
          ms: Date.now() - startedAt,
          epoch: this._epoch,
          code,
        });
        // A completed diagnosis (doctor: ok:false, error null, data.checks
        // present) is a normal report the caller consumes — not a failure to
        // surface on the Console. search+PATH_NOT_FOUND is the expected
        // empty-DB state: trace ring keeps the machine code and the UI keeps
        // its card, no red log. Only other authority rejections log, with
        // the real exit code from the transport error (rc0 is exit=0).
        const hasAuthorityError =
          envelope.error !== null && envelope.error !== undefined;
        const isExpectedEmptyDb = op === "search" && code === "PATH_NOT_FOUND";
        const vectorState =
          envelope.data !== null &&
          typeof envelope.data === "object" &&
          "vector_state" in envelope.data
            ? envelope.data.vector_state
            : undefined;
        const isExpectedVectorState =
          op === "retrieve" &&
          code === "PRECONDITION_FAILED" &&
          (vectorState === "not_built" || vectorState === "stale");
        const errDetails: unknown =
          envelope.error !== null &&
          typeof envelope.error === "object" &&
          "details" in envelope.error
            ? envelope.error.details
            : undefined;
        const configCode =
          errDetails !== null &&
          typeof errDetails === "object" &&
          "config_code" in errDetails
            ? errDetails.config_code
            : undefined;
        const isExpectedUninitializedConfig =
          (op === "config list" || op === "config set") &&
          code === "VALIDATION_ERROR" &&
          (configCode === "config.not_found" ||
            errMsg === "config.not_found" ||
            (typeof errMsg === "string" &&
              /config\.not_found|paperforge\.json|not initialized/i.test(
                errMsg
              )));
        const isExpectedRetiredEngineSync =
          op === "engine" && code === "UNSUPPORTED_COMMAND";
        if (hasAuthorityError && !isExpectedEmptyDb && !isExpectedVectorState) {
          if (isExpectedUninitializedConfig) {
            console.debug(
              `[PF] expected uninitialized op=${op} stage=pfresult code=${code} config_code=${String(configCode ?? "config.not_found")}`
            );
          } else if (isExpectedRetiredEngineSync) {
            console.debug(
              `[PF] retired python command skipped op=${op} stage=pfresult code=${code}`
            );
          } else {
            traceConsoleError({
              op,
              stage: "pfresult",
              code,
              exitCode: transportExitCode(transportError),
            });
          }
        }
        const rejection = new Error(
          String(errMsg || errCode || "backend_error")
        );
        // Machine contract for structured rejections: the code and the
        // PFResult data (e.g. vector_state) survive on the thrown Error so
        // UI mapping can classify without scraping message text or stdout.
        // Never argv/stdout/stderr/query — only code + data.
        const extras: PfRejectionExtras =
          rejection as unknown as PfRejectionExtras;
        extras.code = code;
        extras.data = ("data" in envelope ? envelope.data : null) ?? null;
        extras.exitCode = transportExitCode(transportError);
        // Keep the raw PFResult so a caller that knows its command's
        // contract (doctor) can still read a completed report.
        extras.stdout = raw;
        throw rejection;
      }
      if (transportError) {
        // rc != 0 but the PFResult claims ok — protocol contradiction;
        // the process-level failure wins. Log ONCE at the outermost
        // terminal with the protocol code (D fix); the catch below must
        // not re-log a downgraded transport_error for the same operation.
        traceRecord({
          ts: Date.now(),
          kind: "error",
          op,
          ok: false,
          ms: Date.now() - startedAt,
          epoch: this._epoch,
          code: "protocol_contradiction",
        });
        traceConsoleError({
          op,
          stage: "protocol",
          code: "protocol_contradiction",
          exitCode: transportExitCode(transportError),
        });
        throw transportError;
      }
      // PFResult data is unwrapped; minimal envelopes retain their shape.
      if (unwrapData && "data" in envelope) return envelope.data as T;
      return parsed as T;
    }
    // Preflight and other legacy surfaces return valid bare JSON.
    if (transportError) {
      traceConsoleError({
        op,
        stage: "process",
        code: "transport_error",
        exitCode: transportExitCode(transportError),
      });
      throw transportError;
    }
    return parsed as T;
  }
  // ── 3b. Configuration & Read-Model Contract (config/auth authority) ──────
  // Ticket 07 Stage 2 step 2: typed surfaces replace config-client.ts. The
  // plugin never builds config argv or touches PFResult `.data` outside this
  // class; every read/mutation routes through the Python authority.

  async configList(): Promise<ConfigListData> {
    return this._cachedRead(
      "config:list",
      30_000,
      () => this._executePfResult<ConfigListData>(["config", "list", "--json"]),
      ["config"]
    );
  }

  async configValidate(): Promise<ConfigValidateData> {
    return this._cachedRead(
      "config:validate",
      30_000,
      () =>
        this._executePfResult<ConfigValidateData>([
          "config",
          "validate",
          "--json",
        ]),
      ["config"]
    );
  }

  async configMigrate(dryRun = false): Promise<ConfigMigrateData> {
    const argv = ["config", "migrate"];
    if (dryRun) argv.push("--dry-run");
    argv.push("--json");
    try {
      return await this._executePfResult<ConfigMigrateData>(argv);
    } finally {
      this.invalidateCache();
    }
  }

  async configSet(
    key: string,
    value: string | boolean
  ): Promise<ConfigSetData> {
    try {
      return await this._executePfResult<ConfigSetData>([
        "config",
        "set",
        key,
        String(value),
        "--json",
      ]);
    } finally {
      this.invalidateCache();
    }
  }

  async embedStatus(): Promise<EmbedStatusData> {
    return this._cachedRead(
      "embed:status",
      30000,
      async () =>
        this._executePfResult<EmbedStatusData>(["embed", "status", "--json"]),
      ["embed", "probe:memory"]
    );
  }

  async memoryStatus(): Promise<MemoryDetailData> {
    return this._cachedRead(
      "memory:status",
      30000,
      async () =>
        this._executePfResult<MemoryDetailData>(["memory", "status", "--json"]),
      ["memory", "probe:memory"]
    );
  }

  /** Credential presence from the authority (`auth status`), never from
   * SecretStorage or settings flags (#173/C1). */
  async credentialAvailable(
    service: "embedding" | "ocr" | "easyscholar" | "trans"
  ): Promise<boolean> {
    return this._cachedRead(
      `auth-status:${service}`,
      60000,
      async () => {
        const data = await this._executePfResult<{
          credentials?: Array<{ state?: string }>;
        }>(["auth", "status", service, "--json"]);
        return data.credentials?.some((c) => c.state === "available") ?? false;
      },
      ["auth", `auth:${service}`]
    );
  }

  /** Fetch OS keyring presence for all 4 credential kinds (`ocr`, `embedding`, `easyscholar`, `trans`).
   * Preserves `"unknown"` in `states` (and omits boolean key so callers checking
   * `typeof authMap[kind] === "boolean"` never wipe saved flags) when the keyring
   * reports `backend_locked`, `permission_denied`, `backend_unavailable`, or `backend_error`. */
  async authStatusAll(): Promise<
    Record<
      string,
      boolean | Record<string, "configured" | "missing" | "unknown"> | undefined
    > & {
      states?: Record<string, "configured" | "missing" | "unknown">;
      backendLocked?: boolean;
    }
  > {
    return this._cachedRead(
      "auth-status:all",
      15000,
      async () => {
        const data = await this._executePfResult<{
          credentials?: Array<{ kind?: string; state?: string }>;
        }>(["auth", "status", "--json"]);
        const states: Record<string, "configured" | "missing" | "unknown"> = {};
        let backendLocked = false;
        const out: Record<
          string,
          | boolean
          | Record<string, "configured" | "missing" | "unknown">
          | undefined
        > & {
          states?: Record<string, "configured" | "missing" | "unknown">;
          backendLocked?: boolean;
        } = {};
        for (const c of data.credentials ?? []) {
          if (typeof c?.kind !== "string" || !c.kind) continue;
          const st = String(c.state ?? "").toLowerCase();
          if (st === "available") {
            out[c.kind] = true;
            states[c.kind] = "configured";
          } else if (st === "missing") {
            out[c.kind] = false;
            states[c.kind] = "missing";
          } else if (
            st === "backend_locked" ||
            st === "permission_denied" ||
            st === "backend_unavailable" ||
            st === "backend_error"
          ) {
            states[c.kind] = "unknown";
            backendLocked = true;
          } else {
            states[c.kind] = "unknown";
          }
        }
        out.states = states;
        out.backendLocked = backendLocked;
        return out;
      },
      ["auth"]
    );
  }

  /** #173/C1: `paperforge auth set <kind> --stdin` — the secret travels
   * only via child stdin, never argv, env, files, or settings; the
   * NodeProcessTransport owns the sanitized env. Mutation: bumps the
   * cache epoch so stale `credentialAvailable`/`describeAction` reads
   * (e.g. a cached `unavailable` before the key was saved) never survive
   * it. `replace` defaults to true (user Save); the legacy SecretStorage
   * migration passes `{replace: false}` so a stale host copy can never
   * overwrite a live keyring value. */
  async authSetSecret(
    kind: "ocr" | "embedding" | "easyscholar" | "trans",
    secret: string,
    options?: { replace?: boolean }
  ): Promise<boolean> {
    const argv = ["auth", "set", kind, "--stdin"];
    if (options?.replace !== false) argv.push("--replace");
    argv.push("--json");
    try {
      await this._executePfResult(argv, { stdin: secret + "\n" });
      return true;
    } finally {
      this.invalidateCache();
    }
  }

  /** Delete a credential slot from the OS keyring (`paperforge auth delete <slot> --yes --json`). */
  async authDeleteSecret(
    slot: "ocr" | "embedding" | "easyscholar" | "trans"
  ): Promise<boolean> {
    try {
      await this._executePfResult(["auth", "delete", slot, "--yes", "--json"]);
      return true;
    } finally {
      this.invalidateCache();
    }
  }

  async memoryRestoreBackup(): Promise<unknown> {
    try {
      return await this._executePfResult(
        ["memory", "restore-backup", "--json"],
        { timeoutMs: 30000 }
      );
    } finally {
      this.invalidateCache();
    }
  }

  async storageSnapshot(refresh = false): Promise<Record<string, unknown>> {
    if (refresh) this.invalidateTags(["storage"]);
    return this._cachedRead(
      "storage:snapshot",
      15_000,
      async () => {
        if (typeof this._transport.rpc === "function") {
          try {
            const raw = await this._transport.rpc(
              { op: "storage.snapshot", refresh },
              120000
            );
            const parsed = JSON.parse(raw) as Record<string, unknown> | null;
            const hasBuckets =
              Boolean(parsed) &&
              typeof parsed === "object" &&
              parsed!.buckets !== null &&
              typeof parsed!.buckets === "object";
            if (
              parsed &&
              typeof parsed === "object" &&
              (parsed.engine === "rust_native" ||
                parsed.native_engine === true ||
                parsed.native_engine_v2 === true ||
                hasBuckets)
            ) {
              return parsed;
            }
          } catch {
            // Fall through to legacy Python storage.report if older daemon
          }
        }
        return this.storageReport(refresh);
      },
      ["storage"]
    );
  }

  getLastVaultHealthError(): { code?: string; message: string } | null {
    return this._lastVaultHealthError;
  }

  async vaultHealthScan(
    opts: {
      mode?: "fast" | "deep";
      categories?: string[];
      refresh?: boolean;
    } = {}
  ): Promise<VaultHealthScanDto | null> {
    if (typeof this._transport.rpc !== "function") {
      this._lastVaultHealthError = {
        code: "DAEMON_OFFLINE",
        message: "Native daemon RPC unavailable",
      };
      return null;
    }
    const mode = opts.mode === "deep" ? "deep" : "fast";
    const runScan = async (): Promise<VaultHealthScanDto | null> => {
      try {
        const raw = await this._transport.rpc!(
          {
            op: "health.scan",
            mode,
            ...(opts.categories?.length ? { categories: opts.categories } : {}),
          },
          mode === "deep" ? 120000 : 15000
        );
        const parsed = JSON.parse(raw) as {
          ok?: boolean;
          data?: VaultHealthScanDto;
          error?: { code?: string; message?: string } | string;
        } | null;
        if (parsed?.ok && parsed.data && Array.isArray(parsed.data.findings)) {
          this._lastVaultHealthError = null;
          return parsed.data;
        }
        const errObj =
          parsed?.error && typeof parsed.error === "object"
            ? parsed.error
            : undefined;
        const errMsg =
          errObj?.message ??
          (typeof parsed?.error === "string"
            ? parsed.error
            : "Unexpected response from daemon");
        this._lastVaultHealthError = {
          ...(errObj?.code ? { code: errObj.code } : {}),
          message: errMsg,
        };
        return null;
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err ?? "");
        const code = /UNKNOWN_OP|METHOD_NOT_FOUND|unsupported/i.test(rawMsg)
          ? "UNKNOWN_OP"
          : /timeout|timed out/i.test(rawMsg)
            ? "TIMEOUT"
            : /offline|not running|unavailable|ENOENT|ECONNREFUSED/i.test(
                  rawMsg
                )
              ? "DAEMON_OFFLINE"
              : undefined;
        this._lastVaultHealthError = {
          ...(code ? { code } : {}),
          message: rawMsg || "Health check request failed",
        };
        return null;
      }
    };
    if (mode === "deep" || opts.refresh) {
      return runScan();
    }
    const catsKey = opts.categories?.length
      ? opts.categories.slice().sort().join(",")
      : "";
    return this._cachedRead(
      `health:scan:fast:${catsKey}`,
      5_000,
      runScan,
      ["storage", "health", "library"],
      (res) => res !== null
    );
  }

  async vaultHealthApply(
    opts: {
      findingIds?: string[];
      checkIds?: string[];
      dryRun?: boolean;
      confirmTier2?: boolean;
    } = {}
  ): Promise<VaultHealthApplyDto | null> {
    if (typeof this._transport.rpc !== "function") {
      this._lastVaultHealthError = {
        code: "DAEMON_OFFLINE",
        message: "Native daemon RPC unavailable",
      };
      return null;
    }
    try {
      const raw = await this._transport.rpc(
        {
          op: "health.apply",
          dry_run: Boolean(opts.dryRun),
          confirm_tier2: Boolean(opts.confirmTier2),
          ...(opts.findingIds?.length ? { finding_ids: opts.findingIds } : {}),
          ...(opts.checkIds?.length ? { check_ids: opts.checkIds } : {}),
        },
        180000
      );
      const parsed = JSON.parse(raw) as {
        ok?: boolean;
        data?: Omit<VaultHealthApplyDto, "ok">;
        error?: { code?: string; message?: string } | string;
      } | null;
      if (parsed?.ok && parsed.data) {
        this._lastVaultHealthError = null;
        if (!opts.dryRun) {
          this.invalidateTags(["storage", "health", "library", "ocr"]);
        }
        return { ok: true, ...parsed.data };
      }
      const errObj =
        parsed?.error && typeof parsed.error === "object"
          ? parsed.error
          : undefined;
      const errMsg =
        errObj?.message ??
        (typeof parsed?.error === "string"
          ? parsed.error
          : "Health repair did not complete");
      this._lastVaultHealthError = {
        ...(errObj?.code ? { code: errObj.code } : {}),
        message: errMsg,
      };
      return null;
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err ?? "");
      this._lastVaultHealthError = {
        ...(/UNKNOWN_OP|METHOD_NOT_FOUND/i.test(rawMsg)
          ? { code: "UNKNOWN_OP" }
          : {}),
        message: rawMsg || "Health repair request failed",
      };
      return null;
    }
  }

  async vaultHealthDismiss(
    findingId: string,
    scope: "session" | "until_changed" = "until_changed",
    reason = ""
  ): Promise<boolean> {
    if (typeof this._transport.rpc !== "function") return false;
    try {
      const raw = await this._transport.rpc(
        { op: "health.dismiss", finding_id: findingId, scope, reason },
        10000
      );
      const parsed = JSON.parse(raw) as { ok?: boolean } | null;
      if (parsed?.ok) {
        this.invalidateTags(["storage", "health"]);
      }
      return Boolean(parsed?.ok);
    } catch {
      return false;
    }
  }

  async vaultHealthHistory(limit = 30): Promise<VaultHealthAuditEventDto[]> {
    if (typeof this._transport.rpc !== "function") return [];
    try {
      const raw = await this._transport.rpc(
        { op: "health.history", limit },
        15000
      );
      const parsed = JSON.parse(raw) as {
        ok?: boolean;
        data?: { events?: VaultHealthAuditEventDto[] };
      } | null;
      return Array.isArray(parsed?.data?.events) ? parsed!.data!.events! : [];
    } catch {
      return [];
    }
  }

  async storageBrowse(
    params: {
      path?: string;
      sortBy?: "size" | "mtime" | "name";
      sortDir?: "desc" | "asc";
      query?: string;
      safety?: string;
      offset?: number;
      limit?: number;
    } = {}
  ): Promise<Record<string, unknown>> {
    if (typeof this._transport.rpc !== "function") {
      return {
        path: params.path ?? "",
        breadcrumbs: [],
        total_entries: 0,
        total_bytes: 0,
        entries: [],
      };
    }
    const raw = await this._transport.rpc({
      op: "storage.browse",
      path: params.path ?? "",
      sort_by: params.sortBy ?? "size",
      sort_dir: params.sortDir ?? "desc",
      query: params.query ?? "",
      safety: params.safety ?? "all",
      offset: params.offset ?? 0,
      limit: params.limit ?? 200,
    });
    return JSON.parse(raw) as Record<string, unknown>;
  }

  async storageOpStart(params: {
    op:
      | "cache_quarantine"
      | "backups_quarantine"
      | "trash_move"
      | "trash_restore"
      | "trash_purge"
      | "db_compact";
    paths?: string[];
    trashIds?: string[];
    groupId?: string;
    category?: string;
    all?: boolean;
    force?: boolean;
  }): Promise<Record<string, unknown>> {
    if (typeof this._transport.rpc !== "function") {
      throw new Error("Native daemon RPC unavailable");
    }
    const raw = await this._transport.rpc({
      op: "storage.op.start",
      action: params.op,
      paths: params.paths,
      trash_ids: params.trashIds,
      group_id: params.groupId,
      category: params.category,
      all: params.all,
      force: params.force,
    });
    this.invalidateTags(["storage", "health", "library", "ocr"]);
    return JSON.parse(raw) as Record<string, unknown>;
  }

  async storageTrashItems(
    params: {
      groupId?: string;
      query?: string;
      offset?: number;
      limit?: number;
    } = {}
  ): Promise<Record<string, unknown>> {
    if (typeof this._transport.rpc !== "function") {
      return {
        group_id: params.groupId ?? "",
        total: 0,
        offset: 0,
        limit: 100,
        items: [],
      };
    }
    const raw = await this._transport.rpc({
      op: "storage.trash.items",
      group_id: params.groupId ?? "",
      query: params.query ?? "",
      offset: params.offset ?? 0,
      limit: params.limit ?? 100,
    });
    return JSON.parse(raw) as Record<string, unknown>;
  }

  async storageOpCancel(jobId = ""): Promise<Record<string, unknown>> {
    if (typeof this._transport.rpc !== "function") {
      return { cancelled: false };
    }
    const raw = await this._transport.rpc({
      op: "storage.op.cancel",
      job_id: jobId,
    });
    return JSON.parse(raw) as Record<string, unknown>;
  }

  async storageOpStatus(): Promise<Record<string, unknown> | null> {
    if (typeof this._transport.rpc !== "function") return null;
    const raw = await this._transport.rpc({ op: "storage.op.status" });
    return JSON.parse(raw) as Record<string, unknown> | null;
  }

  async storageReport(refresh = false): Promise<Record<string, unknown>> {
    const argv = ["storage", "report", "--json"];
    if (refresh) argv.splice(2, 0, "--refresh");
    if (refresh) this.invalidateTags(["storage"]);
    return this._cachedRead(
      "storage:report",
      30000,
      async () =>
        this._executePfResult<Record<string, unknown>>(argv, {
          timeoutMs: 120000,
        }),
      ["storage"]
    );
  }

  async storageCompact(
    apply = false,
    force = false
  ): Promise<Record<string, unknown>> {
    const argv = ["storage", "compact", "--json"];
    if (apply) argv.splice(2, 0, "--apply");
    if (force) argv.splice(2, 0, "--force");
    try {
      return await this._executePfResult<Record<string, unknown>>(argv, {
        timeoutMs: 300000,
      });
    } finally {
      if (apply) this.invalidateTags(["storage", "library", "ocr"]);
    }
  }

  async storageTrashPurge(opts: {
    group?: string;
    trashIds?: string[];
    all?: boolean;
    yes: boolean;
  }): Promise<Record<string, unknown>> {
    const argv = ["storage", "trash-purge"];
    if (opts.all) argv.push("--all");
    if (opts.group) argv.push("--group", opts.group);
    if (Array.isArray(opts.trashIds)) {
      for (const id of opts.trashIds) {
        if (id) argv.push("--trash-id", id);
      }
    }
    if (opts.yes) argv.push("--yes");
    argv.push("--json");
    try {
      return await this._executePfResult<Record<string, unknown>>(argv, {
        timeoutMs: 120000,
      });
    } finally {
      this.invalidateTags(["storage", "library", "ocr"]);
    }
  }

  async storageTrashRestore(trashId: string): Promise<Record<string, unknown>> {
    try {
      return await this._executePfResult<Record<string, unknown>>(
        ["storage", "trash-restore", "--trash-id", trashId, "--json"],
        { timeoutMs: 60000 }
      );
    } finally {
      this.invalidateTags(["storage", "library", "ocr"]);
    }
  }

  async storageCacheQuarantine(
    apply = false,
    refresh = false
  ): Promise<Record<string, unknown>> {
    const argv = ["storage", "cache-quarantine"];
    if (apply) argv.push("--apply");
    if (refresh) argv.push("--refresh");
    argv.push("--json");
    try {
      return await this._executePfResult<Record<string, unknown>>(argv, {
        timeoutMs: 300000,
      });
    } finally {
      if (apply) this.invalidateTags(["storage", "ocr"]);
    }
  }

  async storageBackupsQuarantine(
    apply = false
  ): Promise<Record<string, unknown>> {
    const argv = ["storage", "backups-quarantine"];
    if (apply) argv.push("--apply");
    argv.push("--json");
    try {
      return await this._executePfResult<Record<string, unknown>>(argv, {
        timeoutMs: 180000,
      });
    } finally {
      if (apply) this.invalidateTags(["storage"]);
    }
  }

  /** #174 RC: ChromaDB -> sqlite-vec backend migration. */
  async embedMigrate(): Promise<unknown> {
    try {
      return await this._executePfResult(["embed", "migrate", "--json"], {
        timeoutMs: 600000,
      });
    } finally {
      this.invalidateTags(["embed", "memory", "retrieve", "probe:memory"]);
    }
  }

  /** On-demand diagnostic read (`runtime-health --json`); output is a
   * warm-up side effect — status text comes from probe envelopes. */
  async runtimeHealth(): Promise<unknown> {
    return this._executePfResult(["runtime-health", "--json"], {
      timeoutMs: 30000,
    });
  }

  /** Dashboard stats DTO — the canonical index item list travels INSIDE
   * this payload (Python is the only reader of its own canonical index);
   * the UI never inspects canonical files. */
  async dashboardStats(): Promise<DashboardStatsData> {
    return this._executePfResult<DashboardStatsData>(["dashboard", "--json"], {
      timeoutMs: 30000,
    });
  }

  /** Dry-run preflight plan for native Rust `ocr` pipeline (OCR -> Memory -> Auto-Embed). */
  async planIndexRun(
    keys?: string[],
    opts?: { force?: boolean }
  ): Promise<IndexPlanDto> {
    const argv = ["ocr", "--dry-run", "--json"];
    if (opts?.force) {
      argv.push("--force");
    }
    if (Array.isArray(keys) && keys.length > 0) {
      for (const k of keys) {
        const clean = String(k || "").trim();
        if (clean) argv.push("--key", clean);
      }
    } else {
      argv.push("--all");
    }
    return this._executePfResult<IndexPlanDto>(argv, { timeoutMs: 60000 });
  }

  /**
   * Dispatch the native Rust `ocr` indexing pipeline (`OCR -> build_memory_db ->
   * maybe_trigger_auto_embed`) via structured streaming (`ocr --stream`).
   */
  async runOcrIndex(
    scope: ActionScope = { kind: "all" },
    options?: StreamOptions & { planToken?: string; force?: boolean }
  ): Promise<ActionRunResult> {
    const argv = ["ocr", "--stream"];
    if (options?.force) {
      argv.push("--force");
    }
    if (scope.kind === "papers" && Array.isArray(scope.keys)) {
      for (const k of scope.keys) {
        const clean = String(k || "").trim();
        if (clean) argv.push("--key", clean);
      }
    }
    if (options?.planToken) {
      argv.push("--plan-token", options.planToken);
    }
    try {
      const handle = this.streamOperation("ocr", argv, options);
      const outcome = await handle.outcome;
      const terminalEv = outcome.events.find((event) =>
        ["result", "error", "cancelled"].includes(event.event)
      );
      let payload =
        (terminalEv?.result as Record<string, unknown> | null) ?? null;
      if (!outcome.ok && (outcome.protocolFailure || !payload)) {
        const code = outcome.cancelled
          ? "action.cancelled"
          : outcome.protocolFailure
            ? "protocol_failure"
            : "transport_error";
        payload = {
          ok: false,
          error: {
            code,
            message: outcome.cancelled
              ? "Operation cancelled"
              : "Backend operation ended without a valid terminal result",
          },
        };
      }
      return {
        ok: outcome.ok,
        payload,
        exitCode: outcome.exitCode ?? (outcome.ok ? 0 : 1),
        cancelled: outcome.cancelled,
      };
    } catch (err) {
      return {
        ok: false,
        payload: {
          ok: false,
          error: {
            code: rejectionCode(err) ?? "transport_error",
            message:
              err instanceof Error ? err.message : "Operation failed to start",
          },
        },
        exitCode: transportExitCode(err) ?? 1,
      };
    }
  }

  /** Fast read-only Rust paper-board projection (<5ms). */
  async paperBoard(key: string): Promise<PaperBoardDto> {
    return this._cachedRead(
      `paper-board:${key}`,
      10_000,
      () =>
        this._executePfResult<PaperBoardDto>(
          ["paper-board", "--key", key, "--json"],
          { timeoutMs: 10000 }
        ),
      [`paper:${key}`, "library", "ocr"]
    );
  }

  // ── Display-fulltext version authority (Ticket 07 step 6 item 6) ──────
  /** Version discovery + manifest interpretation + canonical artifact
   * paths — Python authority. The UI renders these DTOs and may read the
   * returned `source_path` for presentation/diff only. */
  async versionsList(): Promise<PaperVersionInfoDTO[]> {
    const data = await this._executePfResult<{
      papers?: PaperVersionInfoDTO[];
    }>(["versions", "list", "--json"]);
    return Array.isArray(data?.papers) ? data.papers : [];
  }

  /** One paper's manifest. A paper with no manifest is a legitimate empty
   * state (Python returns ok with empty lists). */
  async versionsShow(key: string): Promise<VersionShowDTO> {
    const data = await this._executePfResult<VersionShowDTO>([
      "versions",
      "show",
      "--key",
      key,
      "--json",
    ]);
    return {
      versions: Array.isArray(data?.versions) ? data.versions : [],
      current_label: data?.current_label ?? "",
      current_path: data?.current_path ?? "",
      ...(typeof data?.restored_pinned === "boolean"
        ? { restored_pinned: data.restored_pinned }
        : {}),
      ...(data?.sidecar_impact ? { sidecar_impact: data.sidecar_impact } : {}),
    };
  }

  /** Legacy pre-rebuild backup recognition (filename + timestamp semantics
   * are Python-owned). */
  async versionsBackups(key: string): Promise<VersionEntryDTO[]> {
    const data = await this._executePfResult<{
      backups?: VersionEntryDTO[];
    }>(["versions", "backups", "--key", key, "--json"]);
    return Array.isArray(data?.backups) ? data.backups : [];
  }

  /** Canonical artifact paths for a label (current label when omitted). */
  async versionsPaths(key: string, label?: string): Promise<VersionPathsDTO> {
    const argv = ["versions", "paths", "--key", key];
    if (label) argv.push("--label", label);
    argv.push("--json");
    return this._executePfResult<VersionPathsDTO>(argv);
  }

  /** Display-only restore: Python performs the copy AND persists
   * restore_provenance (authority mutation → epoch invalidation). */
  async versionsRestore(
    key: string,
    label: string
  ): Promise<{
    target_path: string;
    label: string;
    provenance_persisted: boolean;
  }> {
    try {
      const data = await this._executePfResult<{
        target_path?: string;
        label?: string;
        provenance_persisted?: boolean;
      }>(["versions", "restore", "--key", key, "--label", label, "--json"]);
      if (data?.provenance_persisted === false) {
        traceConsoleError({
          op: "versions.restore.provenance",
          stage: "result",
          code: "restore.provenance_not_persisted",
          exitCode: 0,
        });
      }
      return {
        target_path: data?.target_path ?? "",
        label: data?.label ?? label,
        // restored BYTES are authoritative; provenance is best-effort
        // metadata and this flag reports the truth.
        provenance_persisted: data?.provenance_persisted === true,
      };
    } finally {
      this.invalidateTags([`paper:${key}`, "ocr", "library"]);
    }
  }

  /** Reset live display fulltext back to canonical fulltext and clear restore_provenance. */
  async versionsResetLive(key: string): Promise<VersionsResetLiveResultDTO> {
    try {
      const data = await this._executePfResult<
        Partial<VersionsResetLiveResultDTO>
      >(["versions", "reset-live", "--key", key, "--json"]);
      return {
        intent: data?.intent ?? "versions-reset-live",
        key: data?.key ?? key,
        source_path: data?.source_path ?? "",
        target_path: data?.target_path ?? "",
        provenance_cleared: data?.provenance_cleared === true,
      };
    } finally {
      this.invalidateTags([`paper:${key}`, "ocr", "library"]);
    }
  }

  /** Python-authoritative note workflow flag mutation
   * (`note set-flag`). The dashboard workflow toggles (do_ocr/analyze)
   * must NEVER write Obsidian frontmatter client-side — the note is
   * Python's own literature note; the client passes key/field/value
   * only. Unknown fields fail closed backend-side. */
  async setNoteFlag(
    key: string,
    field: "do_ocr" | "analyze",
    value: boolean
  ): Promise<{ changed: boolean }> {
    try {
      const data = await this._executePfResult<{ changed?: boolean }>([
        "note",
        "set-flag",
        "--key",
        key,
        "--field",
        field,
        "--value",
        value ? "true" : "false",
        "--json",
      ]);
      return { changed: data?.changed === true };
    } finally {
      // Tag-scoped invalidation: advances epoch & evicts this paper's cached
      // status + OCR queue without nuking 25–145s global probe caches.
      this.invalidateTags([`paper:${key}`, "ocr", "library"]);
    }
  }

  /** Canonical paper identity resolver (`paper-lookup --from-path`). The
   * plugin passes ONLY the host fact (the active vault-relative path);
   * frontmatter, the canonical index, and workspace-key derivation are
   * Python authority — never inferred from files client-side. */
  async resolvePaperContext(
    vaultRelativePath: string
  ): Promise<PaperIdentity | null> {
    const data = await this._executePfResult<{
      identity?: PaperIdentity | null;
    }>(["paper-lookup", "--from-path", vaultRelativePath, "--json"]);
    return data?.identity ?? null;
  }

  /** Resolve a citation key / DOI / zotero key to the canonical zotero key
   * via `paper-lookup <query>` (gateway lookup_paper). Returns null when the
   * backend has no match — callers keep the raw key as fallback. */
  async resolvePaperKeyByQuery(query: string): Promise<string | null> {
    const q = (query || "").trim();
    if (!q) return null;
    const data = await this._executePfResult<{
      results?: Array<{ zotero_key?: string }>;
    }>(["paper-lookup", q, "--json"]);
    const first = data?.results?.find((r) => r?.zotero_key);
    return first?.zotero_key ?? null;
  }

  /** Backend version (`paperforge --version`). argparse fires the version
   * action during parse (before --vault validation), printing a plain
   * `paperforge X.Y.Z` line — not a PFResult. */
  async backendVersion(): Promise<string> {
    const raw = await this._executeRaw(["--version"]);
    return raw.trim().replace(/^paperforge\s+/, "");
  }

  /** Explicit diagnostic read (`doctor --json`). No cache — a user-invoked
   * check must always hit the authority. */
  async doctor(): Promise<Record<string, unknown>> {
    // `doctor` exits 1 with ok:false and NO error whenever any check fails:
    // that is a completed diagnosis, not an authority rejection. Return the
    // report (flagged ok:false) instead of discarding it as "backend_error".
    try {
      return await this._executePfResult(["doctor", "--json"]);
    } catch (err: unknown) {
      const stdout = (err as { stdout?: unknown } | null)?.stdout;
      const report = parseDoctorReport(
        typeof stdout === "string" ? stdout : null
      );
      if (report) return report;
      throw err;
    }
  }

  /** Authority repair mutation (`repair --fix --fix-paths --json`). */
  async repair(): Promise<Record<string, unknown>> {
    try {
      return await this._executePfResult(
        ["repair", "--fix", "--fix-paths", "--json"],
        { timeoutMs: 600000 }
      );
    } finally {
      this.invalidateCache();
    }
  }

  async listActions(): Promise<ActionDescriptor[]> {
    return this._cachedRead(
      "action:list",
      300000,
      async () => {
        const data = await this._executePfResult<{
          actions?: ActionDescriptor[];
        }>(["action", "list", "--json"]);
        return Array.isArray(data?.actions) ? data.actions : [];
      },
      ["action"]
    );
  }

  async describeAction(actionId: string): Promise<ActionDescriptor> {
    return this._cachedRead(
      `action:describe:${actionId}`,
      300000,
      async () => {
        return this._executePfResult<ActionDescriptor>([
          "action",
          "describe",
          actionId,
          "--json",
        ]);
      },
      ["action", `action:${actionId}`]
    );
  }

  /**
   * Execute an action dynamically based on its backend execution_mode:
   * - execution_mode === "result" -> executes single JSON via transport.execute.
   * - execution_mode === "stream" -> routes to streamAction (OperationLock gated).
   *
   * Uses buildActionArgv(req) as the single authoritative argv constructor,
   * preserving scope, keys, confirm, and follow flags across both branches.
   *
   * `index.run` resolves its static execution_mode from the cached
   * `action list` rows: `action describe index.run` runs a full-library
   * preflight (AllScope plan) backend-side, so it must never sit between
   * confirmation and dispatch. A missing list entry fails closed here;
   * every other action still uses `describeAction` unchanged.
   *
   * Mutation: NEVER deduplicated. Bumps epoch on completion.
   */
  async runAction(
    req: ActionRequest,
    streamOptions?: StreamOptions
  ): Promise<ActionRunResult> {
    // ponytail: index.run-only static seam; non-index actions keep describe.
    let desc: ActionDescriptor | undefined;
    if (req.action_id === "index.run") {
      const actions = await this.listActions();
      desc = actions.find((a) => a.action_id === "index.run");
      if (!desc?.execution_mode) {
        traceRecord({
          ts: Date.now(),
          kind: "error",
          op: "action.index.run",
          ok: false,
          code: "action.unavailable",
        });
        return {
          ok: false,
          payload: {
            ok: false,
            action_id: req.action_id,
            availability: "unavailable",
            availability_reason:
              "index.run descriptor missing from action list",
            error: {
              code: "action.unavailable",
              message: "index.run descriptor missing from action list",
              details: {},
            },
          },
          exitCode: 1,
        };
      }
    } else {
      desc = await this.describeAction(req.action_id);
    }
    const actionLane = resolveOperationLane(req.action_id);
    const localBusy =
      desc?.execution_mode === "stream" && this.isOperationActive(actionLane);
    if (
      localBusy ||
      (desc?.availability && desc.availability !== ACTION_AVAILABLE)
    ) {
      const availability = localBusy ? "busy" : desc!.availability;
      const reason = localBusy
        ? "Another operation is already active"
        : desc?.availability_reason;
      traceRecord({
        ts: Date.now(),
        kind: "error",
        op: `action.${req.action_id}`,
        ok: false,
        code: availability === "busy" ? "action.busy" : "action.unavailable",
      });
      return {
        ok: false,
        payload: {
          ok: false,
          action_id: req.action_id,
          availability,
          availability_reason: reason,
          error: {
            code:
              availability === "busy" ? "action.busy" : "action.unavailable",
            message: reason || availability,
            details: {},
          },
        },
        exitCode: 1,
      };
    }
    const actionReq: ActionRequest = {
      ...req,
      scope: req.scope ?? { kind: "all" },
    };
    const argv = buildActionArgv(actionReq);

    if (desc?.execution_mode === "stream") {
      try {
        const handle = this.streamOperation(
          `action.${req.action_id}`,
          argv,
          streamOptions
        );
        const outcome = await handle.outcome;
        // streamOperation owns the single Console terminal; this adapter only
        // preserves a safe machine-readable rejection for action consumers.
        const terminalEv = outcome.events.find((event) =>
          ["result", "error", "cancelled"].includes(event.event)
        );
        let payload =
          (terminalEv?.result as Record<string, unknown> | null) ?? null;
        if (!outcome.ok && (outcome.protocolFailure || !payload)) {
          const code = outcome.cancelled
            ? "action.cancelled"
            : outcome.protocolFailure
              ? "protocol_failure"
              : "transport_error";
          payload = {
            ok: false,
            error: {
              code,
              message: outcome.cancelled
                ? "Operation cancelled"
                : "Backend operation ended without a valid terminal result",
            },
          };
        }
        return {
          ok: outcome.ok,
          payload,
          exitCode: outcome.exitCode ?? (outcome.ok ? 0 : 1),
          cancelled: outcome.cancelled,
        };
      } catch (err) {
        return {
          ok: false,
          payload: {
            ok: false,
            error: {
              code: rejectionCode(err) ?? "transport_error",
              message:
                err instanceof Error
                  ? err.message
                  : "Operation failed to start",
            },
          },
          exitCode: transportExitCode(err) ?? 1,
        };
      }
    }

    let raw: string;
    let exitCode = 0;
    try {
      try {
        raw = await this._executeRaw(argv);
      } catch (err: unknown) {
        const failureOut: unknown =
          err !== null && typeof err === "object" && "stdout" in err
            ? err.stdout
            : undefined;
        const failureExit: unknown =
          err !== null && typeof err === "object" && "exitCode" in err
            ? err.exitCode
            : undefined;
        if (typeof failureOut !== "string" || !failureOut.trim()) {
          throw err;
        }
        raw = failureOut;
        exitCode = typeof failureExit === "number" ? failureExit : 1;
      }
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(raw);
        if (
          !payload ||
          typeof payload !== "object" ||
          typeof payload.ok !== "boolean"
        ) {
          throw new Error("Expected a PFResult with boolean ok");
        }
      } catch {
        traceConsoleError({
          op: `action.${actionReq.action_id}`,
          stage: "result",
          code: "protocol_error",
          exitCode,
        });
        return {
          ok: false,
          payload: {
            ok: false,
            error: {
              code: "protocol_error",
              message: "Invalid action PFResult JSON",
            },
          },
          exitCode,
        };
      }
      if (exitCode !== 0 && payload.ok) {
        // Single terminal: the inner throw is caught below, which logs the
        // outermost failure once with the protocol code — never re-log here
        // and never downgrade to transport_error (D fix).
        throw Object.assign(
          new Error("Action reported success after a non-zero exit"),
          { exitCode, protocolContradiction: true }
        );
      }
      if (payload.ok !== true) {
        const perrCode: unknown =
          payload.error !== null &&
          typeof payload.error === "object" &&
          "code" in payload.error
            ? payload.error.code
            : undefined;
        traceConsoleError({
          op: `action.${actionReq.action_id}`,
          stage: "result",
          code: String(perrCode || "backend_error"),
          exitCode,
        });
      }
      return { ok: payload.ok === true, payload, exitCode };
    } catch (err: unknown) {
      const exitOf: unknown =
        err !== null && typeof err === "object" && "exitCode" in err
          ? err.exitCode
          : undefined;
      const exitNum = typeof exitOf === "number" ? exitOf : 1;
      const isContradiction: unknown =
        err !== null &&
        typeof err === "object" &&
        "protocolContradiction" in err
          ? err.protocolContradiction
          : undefined;
      const errCodeOf: unknown =
        err !== null && typeof err === "object" && "code" in err
          ? err.code
          : undefined;
      // NO_NATIVE_DAEMON / NO_PYTHON are expected setup states, not failures:
      // keep the machine code and suppress the Console.
      const isExpectedSetup =
        errCodeOf === "NO_NATIVE_DAEMON" || errCodeOf === "NO_PYTHON";
      if (!isExpectedSetup) {
        traceConsoleError({
          op: `action.${actionReq.action_id}`,
          stage: "result",
          code: isContradiction ? "protocol_contradiction" : "transport_error",
          exitCode: exitNum,
        });
      }
      return {
        ok: false,
        payload: isContradiction
          ? {
              ok: false,
              error: {
                code: "protocol_contradiction",
                message: err instanceof Error ? err.message : String(err),
              },
            }
          : isExpectedSetup
            ? {
                ok: false,
                error: {
                  code: String(errCodeOf),
                  message: err instanceof Error ? err.message : String(err),
                },
              }
            : {
                ok: false,
                error: {
                  code: "transport_error",
                  message: err instanceof Error ? err.message : String(err),
                },
              },
        exitCode: exitNum,
      };
    } finally {
      const tags = invalidationTagsForOperation(req.action_id, argv);
      if (tags === undefined) {
        this.invalidateCache();
      } else if (tags.length > 0) {
        this.invalidateTags(tags);
      }
    }
  }

  streamAction(
    req: ActionRequest | string,
    scope: ActionScope = { kind: "all" },
    options?: StreamOptions
  ): StreamHandle {
    const actionReq: ActionRequest =
      typeof req === "string" ? { action_id: req, scope } : req;
    const argv = buildActionArgv(actionReq);
    return this.streamOperation(`action.${actionReq.action_id}`, argv, options);
  }

  // ── 4. Operation Contract (Setup, Sync, Maintenance) ──────────────────────

  setup(args: SetupArgs, options?: StreamOptions): StreamHandle {
    const argv = ["setup", "--json"];
    if (args.modular || !args.headless) argv.push("--modular");
    if (args.systemDir) argv.push("--system-dir", args.systemDir);
    if (args.resourcesDir) argv.push("--resources-dir", args.resourcesDir);
    if (args.literatureDir) argv.push("--literature-dir", args.literatureDir);
    if (args.baseDir) argv.push("--base-dir", args.baseDir);
    if (args.zoteroData) argv.push("--zotero-data", args.zoteroData);
    if (
      Array.isArray(args.zoteroSelectedCollections) &&
      args.zoteroSelectedCollections.length > 0
    ) {
      argv.push(
        "--zotero-selected-collections",
        JSON.stringify(args.zoteroSelectedCollections)
      );
    }
    if (args.agent) argv.push("--agent", args.agent);
    if (args.skipChecks) argv.push("--skip-checks");

    return this.streamOperation("foundation.setup", argv, options);
  }

  async sync(dryRun = false): Promise<Record<string, unknown>> {
    const blocked = this._syncBlockReason?.();
    if (blocked && !dryRun) throw new Error(blocked);
    const argv = ["sync", "--json"];
    if (dryRun) argv.push("--dry-run");
    try {
      if (
        !dryRun &&
        typeof this._transport.getDaemonStderrTail === "function"
      ) {
        const handle = this.streamOperation("sync", argv);
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          handle.stop();
        }, 120_000);
        const outcome = await handle.outcome.finally(() => clearTimeout(timer));
        const term = outcome.events.find((ev) =>
          ["result", "error", "cancelled"].includes(ev.event)
        );
        const payload =
          (term?.result as Record<string, unknown> | null) ?? null;
        if (timedOut) {
          throw new Error("Sync timed out after 120s");
        }
        if (outcome.cancelled) {
          throw new Error("Sync cancelled");
        }
        if (!outcome.ok) {
          const errObj = payload?.error as
            | { message?: string; code?: string }
            | undefined;
          throw new Error(
            errObj?.message ||
              outcome.protocolFailure ||
              `Sync failed (exit ${outcome.exitCode ?? 1})`
          );
        }
        return payload ?? { ok: true };
      }
      return await this._executePfResult(argv, { timeoutMs: 120_000 }, false);
    } finally {
      if (!dryRun) {
        this.invalidateTags([
          "library",
          "search",
          "ocr",
          "probe:library",
          "probe:all",
        ]);
      }
    }
  }

  // ── 5. Queries & Search Gateway ───────────────────────────────────────────

  /** JSONL is read on every call; independent of metadata/vector caches. */
  async readingRecords(
    query: string,
    includeHistory = false
  ): Promise<{ matches: ResearchRecord[] }> {
    const argv = ["reading-log", "--search", query, "--json"];
    if (includeHistory) argv.push("--include-history");
    return this._executePfResult(argv);
  }

  async saveReadingRecord(
    paper: string,
    fields: Record<string, string>,
    source?: ResearchSource
  ): Promise<{ id: string; provenance: ResearchProvenance }> {
    const argv = ["reading-log", "--write", paper, "--json"];
    for (const field of ["excerpt", "usage", "context", "section", "note"]) {
      if (fields[field]) argv.push("--" + field, fields[field]);
    }
    if (source) argv.push("--source-json", JSON.stringify(source));
    return this._executePfResult(argv);
  }

  async correctReadingRecord(
    record: ResearchRecord,
    correction: string,
    reason: string
  ): Promise<{ jsonl_id: string }> {
    return this._executePfResult([
      "reading-log",
      "--correct",
      record.id,
      "--paper",
      record.paper_id,
      "--correction",
      correction,
      "--reason",
      reason,
      "--json",
    ]);
  }

  async readingRecordSource(
    record: ResearchRecord
  ): Promise<ResearchSource & { provenance: ResearchProvenance }> {
    return this._executePfResult([
      "reading-log",
      "--source-check",
      record.id,
      "--paper",
      record.paper_id,
      "--json",
    ]);
  }

  async relatedPapers(
    paperKey: string,
    options?: RelatedPapersOptions
  ): Promise<RelatedPapersResponseDto> {
    const cleanKey = paperKey.trim();
    const args: string[] = ["related", cleanKey, "--json"];
    if (typeof options?.limit === "number") {
      args.push("--limit", String(Math.max(1, Math.min(30, options.limit))));
    }
    if (typeof options?.minScore === "number") {
      args.push("--min-score", String(options.minScore));
    }
    if (options?.mode) {
      args.push("--mode", options.mode);
    }
    if (options?.includeEvidence === false) {
      args.push("--no-evidence");
    }
    return this._executePfResult<RelatedPapersResponseDto>(args);
  }

  async search(
    query: string,
    options?: number | SearchOptions
  ): Promise<SearchResult[]> {
    const opts: SearchOptions =
      typeof options === "number" ? { limit: options } : (options ?? {});
    const limit = opts.limit ?? 20;
    const cleanQuery = query.trim();
    const cacheKey = `search:${cleanQuery}:${limit}`;
    return this._cachedRead(
      cacheKey,
      30000,
      async () => {
        // Structured path: PFResult rejections keep code/data for the
        // dashboard card mapping; unwrapMatches still parses the data shape.
        const data = await this._executePfResult<unknown>([
          "search",
          cleanQuery,
          "--limit",
          String(limit),
          "--json",
        ]);
        return unwrapMatches({ data });
      },
      ["search", "library"]
    );
  }

  getLastRetrievalMeta(): RetrievalMetaDto | null {
    return this._lastRetrievalMeta;
  }

  async retrieve(
    query: string,
    options?: number | RetrieveOptions
  ): Promise<EvidenceResultDto[]> {
    const opts: RetrieveOptions =
      typeof options === "number" ? { limit: options } : (options ?? {});
    const limit = opts.limit ?? 5;
    const offset =
      typeof opts.offset === "number" && opts.offset > 0
        ? Math.floor(opts.offset)
        : 0;
    const deep = Boolean(opts.deep);
    const paper = opts.paper?.trim() || "";
    const domain = opts.domain?.trim() || "";
    const expand = opts.expand !== false;
    const evidenceType =
      opts.evidenceType && opts.evidenceType !== "all"
        ? opts.evidenceType
        : "all";
    const cleanQuery = query.trim();
    const signal = opts.signal;
    if (signal?.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      throw err;
    }
    const cacheKey = `retrieve:${cleanQuery}:${limit}:${offset}:${deep}:${paper}:${domain}:${expand}:${evidenceType}`;
    const runFetch = async () => {
      const bundle = await this._cachedRead(
        cacheKey,
        30000,
        async () => {
          // Warm native Model2Vec+FTS5 fast path when Python-only filters are not requested.
          if (
            !deep &&
            !paper &&
            !domain &&
            cleanQuery &&
            typeof this._transport.rpc === "function"
          ) {
            let native: NativeEmbedSearchResultDto | null = null;
            try {
              native = await this.nativeEmbedSearch(cleanQuery, {
                limit,
                offset: offset > 0 ? offset : undefined,
                kind: evidenceType !== "all" ? evidenceType : undefined,
                rewrite: expand,
                mode: "hybrid",
              });
            } catch {
              native = null;
            }
            if (native && native.hits.length > 0) {
              const effMode = String(
                native.mode_effective ?? native.mode ?? ""
              ).toLowerCase();
              const isFtsFallback =
                native.fallback === true || effMode === "fts_fallback";
              const isBm25Only = effMode === "bm25" || isFtsFallback;
              return {
                matches: native.hits.map(mapNativeEmbedHitToEvidence),
                meta: {
                  runtimeVersion: "native-embed",
                  crosslingualRetrieval: !isBm25Only,
                  degraded: isBm25Only,
                  ...(isBm25Only
                    ? {
                        degradedReason: isFtsFallback
                          ? "fts_fallback"
                          : "bm25_only_fallback",
                      }
                    : {}),
                } satisfies RetrievalMetaDto,
              };
            }
          }

          const argv = ["retrieve", cleanQuery, "--limit", String(limit)];
          if (offset > 0) argv.push("--offset", String(offset));
          if (deep) argv.push("--deep");
          if (paper) argv.push("--paper", paper);
          if (domain) argv.push("--domain", domain);
          if (!expand) argv.push("--no-expand");
          if (evidenceType !== "all")
            argv.push("--evidence-type", evidenceType);
          argv.push("--json");
          const data = await this._executePfResult<unknown>(argv);
          return {
            matches: unwrapMatches({ data }) as EvidenceResultDto[],
            meta: parseRetrievalMeta(data),
          };
        },
        ["retrieve", "embed", "memory", ...(paper ? [`paper:${paper}`] : [])]
      );
      this._lastRetrievalMeta = bundle.meta;
      return bundle.matches;
    };
    this._lastRetrievalMeta = null;
    if (!signal) {
      return runFetch();
    }
    return new Promise<EvidenceResultDto[]>((resolve, reject) => {
      const onAbort = () => {
        void this.cancelRetrieve();
        const err = new Error("Aborted");
        err.name = "AbortError";
        reject(err);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      runFetch().then(
        (res) => {
          signal.removeEventListener("abort", onAbort);
          if (!signal.aborted) resolve(res);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          if (!signal.aborted) reject(err);
        }
      );
    });
  }

  async warmupLocalEmbed(): Promise<void> {
    if (typeof this._transport.rpc !== "function") return;
    try {
      await this._transport.rpc({ op: "embed.warmup" });
    } catch {
      // Best-effort silent warmup
    }
  }

  async cancelRetrieve(): Promise<void> {
    if (typeof this._transport.rpc !== "function") return;
    try {
      await this._transport.rpc({ op: "retrieve.cancel" });
    } catch {
      // Best-effort cancellation
    }
  }

  async getLocalEmbedStatus(): Promise<LocalEmbedStatusDto | null> {
    if (typeof this._transport.rpc !== "function") return null;
    try {
      const raw = await this._transport.rpc({ op: "embed.model_status" });
      return JSON.parse(raw) as LocalEmbedStatusDto;
    } catch {
      return null;
    }
  }

  async retryAutoEmbed(): Promise<{
    started: boolean;
    ok?: boolean;
    reason?: string;
  }> {
    if (typeof this._transport.rpc !== "function") return { started: false };
    try {
      const raw = await this._transport.rpc({ op: "embed.retry_auto" });
      return JSON.parse(raw);
    } catch {
      return { started: false };
    }
  }

  async pauseAutoEmbed(): Promise<{
    paused: boolean;
    cancelled: number;
    ok?: boolean;
    reason?: string;
  }> {
    if (typeof this._transport.rpc !== "function") {
      return { paused: false, cancelled: 0 };
    }
    try {
      const raw = await this._transport.rpc({ op: "embed.pause_auto" });
      return JSON.parse(raw) as { paused: boolean; cancelled: number };
    } catch {
      return { paused: false, cancelled: 0 };
    }
  }

  async resumeAutoEmbed(): Promise<{
    started: boolean;
    ok?: boolean;
    reason?: string;
  }> {
    if (typeof this._transport.rpc !== "function") {
      return { started: false };
    }
    try {
      const raw = await this._transport.rpc({ op: "embed.resume_auto" });
      return JSON.parse(raw) as { started: boolean };
    } catch {
      return { started: false };
    }
  }

  /** `read` prints TEXT (no `--json`): the matched passage verbatim. */
  async read(
    key: string,
    find: string,
    source: "auto" | "fulltext" | "pdf" = "auto"
  ): Promise<string> {
    const raw = await this._executeRaw([
      "read",
      key,
      "--find",
      find,
      "--source",
      source,
    ]);
    return raw;
  }

  async paperStatus(query: string): Promise<PaperStatusDTO> {
    return this._cachedRead(
      `paper-status:${query}`,
      30000,
      async () => {
        const raw = await this._executeRaw(["paper-status", query, "--json"]);
        return JSON.parse(raw) as PaperStatusDTO;
      },
      [`paper:${query}`, "library"]
    );
  }

  async queryOcrPapers(keys?: string[]): Promise<OcrPaperRow[]> {
    const sortedKeys = keys ? [...keys].sort() : [];
    const keyPart = sortedKeys.join(",");
    return this._cachedRead(
      `ocr-papers:${keyPart}`,
      10000,
      async () => {
        const argv = ["ocr", "list", "--json"];
        if (sortedKeys.length > 0) {
          argv.push("--keys", ...sortedKeys);
        }
        return ocrRowsFromPayload(await this._executePfResult(argv));
      },
      ["ocr", "library", ...sortedKeys.map((k) => `paper:${k}`)]
    );
  }

  // ── 6. Authority Actions (Render Quality) ──────────────────────────────────

  /** #06 corrective C: Render authority exits rc=1 with a STRUCTURED JSON
   * rejection on stdout (FAILED audit, R_GATE_FAILED, STALE_PROPOSAL,
   * STALE_REVIEWED_PLAN, …). The transport rejects non-zero exits, but the
   * Python decision must survive as a normal authority response — only a
   * genuine spawn/protocol failure may surface as an exception. */
  private async _executeStructuredJson<T>(argv: string[]): Promise<T> {
    let raw: string;
    let exitCode: number | null = 0;
    let transportFailed = false;
    try {
      raw = await this._executeRaw(argv);
    } catch (err: unknown) {
      transportFailed = true;
      exitCode = transportExitCode(err);
      const stdout =
        err !== null && typeof err === "object" && "stdout" in err
          ? err.stdout
          : null;
      if (typeof stdout !== "string" || !stdout.trim()) {
        traceConsoleError({
          op: commandIdentity(argv),
          stage: "process",
          code: rejectionCode(err) ?? "transport_error",
          exitCode,
        });
        throw err;
      }
      raw = stdout;
    }
    let parsed: unknown;
    let code: string | null = null;
    try {
      parsed = JSON.parse(raw);
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        Array.isArray(parsed)
      ) {
        code = "protocol_error";
      }
    } catch {
      code = "protocol_error";
    }
    if (
      !code &&
      transportFailed &&
      parsed &&
      typeof parsed === "object" &&
      "ok" in parsed &&
      parsed.ok === true
    ) {
      code = "protocol_contradiction";
    }
    if (code) {
      traceConsoleError({
        op: commandIdentity(argv),
        stage: "protocol",
        code,
        exitCode,
      });
      throw Object.assign(
        new Error("Backend returned invalid or contradictory authority JSON"),
        {
          code,
          exitCode,
        }
      );
    }
    // Negative audit reports and mutation rejections are authority values,
    // not PFResult failures; preserve them, including nonzero-exit reports.
    return parsed as T;
  }

  async renderAudit(key?: string): Promise<RenderAuditDTO> {
    const argv = ["render", "audit"];
    if (key) argv.push(key);
    argv.push("--json");
    return this._executeStructuredJson<RenderAuditDTO>(argv);
  }

  /** Ticket 06: R/P staging preview for one paper (isolated tmp root; never
   * writes production). Surfaces `p_details[].final_plan_hash` — the exact
   * SHA-256 token `accept-proposal` requires — and `r_details[].object_id`
   * candidates for `promote-r`. */
  async renderReconcileStaging(key: string): Promise<Record<string, unknown>> {
    // `render reconcile` takes POSITIONAL keys — never `--keys` (#06 corrective B).
    const raw = await this._executeStructuredJson<Record<string, unknown>>([
      "render",
      "reconcile",
      key,
      "--json",
    ]);
    const parsed = raw as { papers?: Record<string, unknown>[] };
    return parsed.papers?.find((p) => p.paper_key === key) ?? {};
  }

  async promoteR(
    key: string,
    objectIds: string[] = []
  ): Promise<AuthorityMutationResult> {
    const argv = ["render", "promote-r", key, ...objectIds, "--json"];
    try {
      return await this._executeStructuredJson<AuthorityMutationResult>(argv);
    } finally {
      this.invalidateCache();
    }
  }

  async acceptProposal(
    key: string,
    label: string,
    planHash: string
  ): Promise<AuthorityMutationResult> {
    const argv = [
      "render",
      "accept-proposal",
      key,
      label,
      "--plan-hash",
      planHash,
      "--json",
    ];
    try {
      return await this._executeStructuredJson(argv);
    } finally {
      this.invalidateCache();
    }
  }

  // ── 7. Non-destructive Sidecar PDF Annotations & Diagnostic Read ───────

  async getPdfContext(paperKey: string): Promise<PaperPdfContextDto> {
    return this._executePfResult<PaperPdfContextDto>(
      ["annotations", "pdf-info", paperKey, "--json"],
      { timeoutMs: 30000 }
    );
  }

  async listAnnotations(paperKey: string): Promise<PdfAnnotationDto[]> {
    const data = await this._executePfResult<{
      annotations?: PdfAnnotationDto[];
    }>(["annotations", "list", paperKey, "--json"]);
    return Array.isArray(data?.annotations) ? data.annotations : [];
  }

  async addAnnotation(
    paperKey: string,
    input: {
      page: number;
      rects: number[][];
      kind?: AnnotationKind;
      color?: AnnotationColor | string;
      intent?: AnnotationIntent | string;
      exact_text?: string;
      comment?: string;
      tags?: string[];
      style?: AnnotationStyleDto;
    }
  ): Promise<PdfAnnotationDto> {
    const argv: string[] = [
      "annotations",
      "add",
      paperKey,
      "--page",
      String(input.page),
      "--rects-json",
      JSON.stringify(input.rects),
      "--kind",
      input.kind ?? "highlight",
      "--color",
      input.color ?? "yellow",
      "--intent",
      input.intent ?? "general",
      "--exact-text",
      input.exact_text ?? "",
      "--comment",
      input.comment ?? "",
      "--tags-json",
      JSON.stringify(input.tags ?? []),
    ];
    if (input.style && Object.keys(input.style).length > 0) {
      argv.push("--style-json", JSON.stringify(input.style));
    }
    argv.push("--json");
    try {
      return await this._executePfResult<PdfAnnotationDto>(argv, {
        timeoutMs: 30000,
      });
    } finally {
      this.invalidatePaperScope(paperKey);
    }
  }

  async updateAnnotation(
    paperKey: string,
    annId: string,
    patch: {
      color?: AnnotationColor | string;
      intent?: AnnotationIntent | string;
      comment?: string;
      tags?: string[];
      style?: AnnotationStyleDto;
      rects?: number[][];
    }
  ): Promise<PdfAnnotationDto> {
    const argv: string[] = ["annotations", "update", paperKey, annId];
    if (patch.color !== undefined) argv.push("--color", patch.color);
    if (patch.intent !== undefined) argv.push("--intent", patch.intent);
    if (patch.comment !== undefined) argv.push("--comment", patch.comment);
    if (patch.tags !== undefined)
      argv.push("--tags-json", JSON.stringify(patch.tags));
    if (patch.style !== undefined)
      argv.push("--style-json", JSON.stringify(patch.style));
    if (patch.rects !== undefined)
      argv.push("--rects-json", JSON.stringify(patch.rects));
    argv.push("--json");
    try {
      return await this._executePfResult<PdfAnnotationDto>(argv);
    } finally {
      this.invalidatePaperScope(paperKey);
    }
  }

  async deleteAnnotation(
    paperKey: string,
    annId: string
  ): Promise<{ deleted: boolean; ann_id: string; paper_id: string }> {
    try {
      return await this._executePfResult<{
        deleted: boolean;
        ann_id: string;
        paper_id: string;
      }>(["annotations", "delete", paperKey, annId, "--json"]);
    } finally {
      this.invalidatePaperScope(paperKey);
    }
  }

  async promoteAnnotation(
    paperKey: string,
    annId: string,
    opts?: { usage?: string; project?: string }
  ): Promise<Record<string, unknown>> {
    const argv: string[] = ["annotations", "promote", paperKey, annId];
    if (opts?.usage) argv.push("--usage", opts.usage);
    if (opts?.project) argv.push("--project", opts.project);
    argv.push("--json");
    try {
      return await this._executePfResult<Record<string, unknown>>(argv);
    } finally {
      this.invalidatePaperScope(paperKey);
    }
  }

  async readDiagnosticFulltext(
    paperKey: string,
    maxChars = 80000
  ): Promise<DiagnosticFulltextDto> {
    return this._executePfResult<DiagnosticFulltextDto>(
      [
        "annotations",
        "fulltext-preview",
        paperKey,
        "--max-chars",
        String(maxChars),
        "--json",
      ],
      { timeoutMs: 30000 }
    );
  }

  async adoptAnnotation(
    paperKey: string,
    annId: string
  ): Promise<PdfAnnotationDto> {
    try {
      return await this._executePfResult<PdfAnnotationDto>([
        "annotations",
        "adopt",
        paperKey,
        annId,
        "--json",
      ]);
    } finally {
      this.invalidatePaperScope(paperKey);
    }
  }

  async clearAgentAnnotations(
    paperKey: string,
    lens?: string
  ): Promise<ClearAgentAnnotationsResultDto> {
    const argv: string[] = ["annotations", "clear-agent", paperKey];
    if (lens) argv.push("--lens", lens);
    argv.push("--json");
    try {
      return await this._executePfResult<ClearAgentAnnotationsResultDto>(argv);
    } finally {
      this.invalidatePaperScope(paperKey);
    }
  }

  // ── 8. Living Paper Memory & Base Table Snapshots ────────────────────────

  async getMemoryCard(paperKey: string): Promise<PaperMemoryCardDto> {
    return this._executePfResult<PaperMemoryCardDto>([
      "memory-card",
      "get",
      paperKey,
      "--json",
    ]);
  }

  async refineMemoryCard(
    paperKey: string,
    facet: string,
    content: string
  ): Promise<PaperMemoryCardDto> {
    try {
      const data = await this._executePfResult<
        { card?: PaperMemoryCardDto } & PaperMemoryCardDto
      >([
        "memory-card",
        "refine",
        paperKey,
        "--facet",
        facet,
        "--content",
        content,
        "--json",
      ]);
      return data.card ?? data;
    } finally {
      this.invalidatePaperScope(paperKey);
    }
  }

  async getMemoryCardHistory(
    paperKey: string,
    facet?: string
  ): Promise<MemoryHistoryEntryDto[]> {
    const argv = ["memory-card", "history", paperKey];
    if (facet) {
      argv.push("--facet", facet);
    }
    argv.push("--json");
    const data = await this._executePfResult<{
      history?: MemoryHistoryEntryDto[];
    }>(argv);
    return Array.isArray(data?.history) ? data.history : [];
  }

  async clearMemoryFacet(
    paperKey: string,
    facet: string
  ): Promise<ClearMemoryFacetResultDto> {
    try {
      return await this._executePfResult<ClearMemoryFacetResultDto>([
        "memory-card",
        "clear",
        paperKey,
        "--facet",
        facet,
        "--json",
      ]);
    } finally {
      this.invalidatePaperScope(paperKey);
    }
  }

  async getBaseTableSnapshot(): Promise<BaseTableSnapshotDto> {
    return this._cachedRead(
      "base-snapshot",
      10_000,
      () =>
        this._executePfResult<BaseTableSnapshotDto>([
          "memory-card",
          "base-snapshot",
          "--json",
        ]),
      ["library", "memory", "org"]
    );
  }

  // ── 9. Unified Vault Upgrade & Low-Memory ControlDaemon (ADR-018) ────────

  async vaultUpgradePlan(opts?: {
    fast?: boolean;
  }): Promise<VaultUpgradePlanDto> {
    const argv = ["upgrade", "--plan", "--json"];
    if (opts?.fast) argv.push("--fast-summary");
    const cacheKey = `vault-upgrade-plan:${opts?.fast ? "fast" : "full"}`;
    return this._cachedRead(
      cacheKey,
      15_000,
      () =>
        this._executePfResult<VaultUpgradePlanDto>(argv, {
          timeoutMs: opts?.fast ? 30000 : 120000,
        }),
      ["upgrade", "library"]
    );
  }

  async vaultUpgradeApply(opts?: {
    fastCutover?: boolean;
    deferHeavyDirs?: boolean;
    backfillOcr?: boolean;
    quarantineResiduals?: boolean;
    quarantineIds?: string[];
    quarantineOnly?: boolean;
    noRebuildDb?: boolean;
    zoteroSourceMode?: "sqlite" | "bbt";
    zoteroSelectedCollections?: string[];
    zoteroDataDir?: string;
  }): Promise<VaultUpgradeApplyResultDto> {
    const argv = ["upgrade", "--apply", "--json"];
    if (opts?.fastCutover) argv.push("--fast-cutover");
    if (opts?.deferHeavyDirs) argv.push("--defer-heavy-dirs");
    if (opts?.backfillOcr) argv.push("--backfill-ocr");
    if (opts?.quarantineResiduals) argv.push("--quarantine-residuals");
    if (opts?.quarantineIds?.length) {
      argv.push("--quarantine-ids", opts.quarantineIds.join(","));
    }
    if (opts?.quarantineOnly) argv.push("--quarantine-only");
    if (opts?.noRebuildDb) argv.push("--no-rebuild-db");
    if (opts?.zoteroSourceMode) {
      argv.push("--zotero-source-mode", opts.zoteroSourceMode);
    }
    if (Array.isArray(opts?.zoteroSelectedCollections)) {
      argv.push(
        "--zotero-selected-collections",
        JSON.stringify(opts.zoteroSelectedCollections)
      );
    }
    if (opts?.zoteroDataDir && opts.zoteroDataDir.trim()) {
      argv.push("--zotero-data-dir", opts.zoteroDataDir.trim());
    }
    try {
      return await this._executePfResult<VaultUpgradeApplyResultDto>(argv, {
        timeoutMs: 180000,
      });
    } finally {
      this.invalidateCache();
    }
  }

  async vaultUpgradeFinalizeHeavyCutover(legacyDir?: string): Promise<{
    ok: boolean;
    moved?: string[];
    fallback_used?: boolean;
  }> {
    try {
      if (typeof this._transport.rpc === "function") {
        const raw = await this._transport.rpc(
          {
            op: "upgrade.finalize_heavy_cutover",
            legacy_dir: legacyDir ?? null,
          },
          60000
        );
        const parsed = JSON.parse(raw) as {
          ok?: boolean;
          moved?: string[];
          fallback_used?: boolean;
          data?: { applied?: boolean };
        };
        if (parsed.ok !== undefined) {
          return {
            ok: Boolean(parsed.ok),
            moved: Array.isArray(parsed.moved) ? parsed.moved : undefined,
            fallback_used: Boolean(parsed.fallback_used),
          };
        }
      }
      return { ok: false };
    } finally {
      this.invalidateCache();
    }
  }

  async vaultUpgradeFinalizeOnParentExit(opts: {
    legacyDir?: string;
    parentPid?: number;
    relaunchExe?: string;
    relaunchUri?: string;
  }): Promise<{ ok: boolean; armed?: boolean; parent_pid?: number }> {
    try {
      if (typeof this._transport.rpc !== "function") {
        return { ok: false, armed: false };
      }
      const raw = await this._transport.rpc(
        {
          op: "upgrade.finalize_on_parent_exit",
          legacy_dir: opts.legacyDir ?? null,
          parent_pid: opts.parentPid ?? null,
          relaunch_exe: opts.relaunchExe ?? null,
          relaunch_uri: opts.relaunchUri ?? null,
        },
        10000
      );
      const parsed = JSON.parse(raw) as {
        ok?: boolean;
        armed?: boolean;
        parent_pid?: number;
        data?: { ok?: boolean; armed?: boolean; parent_pid?: number };
      };
      const payload = parsed.data ?? parsed;
      return {
        ok: Boolean(parsed.ok ?? payload.ok),
        armed: Boolean(payload.armed),
        parent_pid:
          typeof payload.parent_pid === "number"
            ? payload.parent_pid
            : undefined,
      };
    } catch {
      return { ok: false, armed: false };
    } finally {
      this.invalidateCache();
    }
  }

  async vaultUpgradeHeal(opts?: {
    priorityKey?: string;
    limit?: number;
    backfillOcr?: boolean;
    pageCacheAuditOnly?: boolean;
  }): Promise<VaultUpgradeHealResultDto> {
    const argv = ["upgrade", "--heal", "--json"];
    if (opts?.priorityKey) argv.push("--priority-key", opts.priorityKey);
    if (typeof opts?.limit === "number" && opts.limit > 0) {
      argv.push("--limit", String(opts.limit));
    }
    if (opts?.backfillOcr) argv.push("--backfill-ocr");
    if (opts?.pageCacheAuditOnly) argv.push("--page-cache-audit-only");
    try {
      return await this._executePfResult<VaultUpgradeHealResultDto>(argv, {
        timeoutMs: 300000,
      });
    } finally {
      this.invalidateCache();
    }
  }

  async vaultUpgradeRollback(): Promise<VaultUpgradeRollbackResultDto> {
    try {
      return await this._executePfResult<VaultUpgradeRollbackResultDto>(
        ["upgrade", "--rollback", "--json"],
        { timeoutMs: 120000 }
      );
    } finally {
      this.invalidateCache();
    }
  }

  /** Non-destructive derived-state reconciliation (`vault.reconcile` / `doctor --reconcile --json`). */
  async reconcileVault(force = false): Promise<VaultReconcileResultDto> {
    const argv = ["doctor", "--reconcile", "--json"];
    if (force) argv.push("--force");
    try {
      if (this.hasDaemonRpc()) {
        try {
          const raw = await this._transport.rpc!(
            { op: "vault.reconcile", force: Boolean(force) },
            60000
          );
          const parsed = JSON.parse(raw) as {
            ok?: boolean;
            data?: VaultReconcileResultDto;
            error?: { message?: string; code?: string };
          };
          if (parsed && typeof parsed === "object") {
            if (parsed.ok === false) {
              throw new Error(
                parsed.error?.message ||
                  parsed.error?.code ||
                  "reconcile failed"
              );
            }
            if ("data" in parsed && parsed.data) {
              return parsed.data;
            }
          }
          return parsed as unknown as VaultReconcileResultDto;
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes("requires string list 'argv'")) {
            throw err;
          }
        }
      }
      return await this._executePfResult<VaultReconcileResultDto>(argv, {
        timeoutMs: 60000,
      });
    } finally {
      this.invalidateCache();
    }
  }

  onDaemonEvent(listener: (event: DaemonPushEvent) => void): () => void {
    if (typeof this._transport.onDaemonEvent === "function") {
      return this._transport.onDaemonEvent(listener);
    }
    return () => {};
  }

  async daemonHealth(): Promise<DaemonHealthDto | null> {
    if (typeof this._transport.rpc !== "function") return null;
    return this._cachedRead(
      "daemon:health",
      2_000,
      async () => {
        const raw = await this._transport.rpc!({ op: "daemon.health" });
        return JSON.parse(raw) as DaemonHealthDto;
      },
      ["daemon"],
      (res) => res !== null
    );
  }

  async daemonSubmitJob(
    kind: "sync" | "ocr" | "embed" | "upgrade.heal",
    opts?: { priorityKey?: string; backfillOcr?: boolean; argv?: string[] }
  ): Promise<{
    accepted: boolean;
    coalesced?: boolean;
    reason?: string;
    job?: DaemonJobDto;
  }> {
    if (typeof this._transport.rpc !== "function") {
      return { accepted: false, reason: "rpc_unavailable" };
    }
    const raw = await this._transport.rpc({
      op: "job.submit",
      kind,
      priority_key: opts?.priorityKey ?? null,
      backfill_ocr: opts?.backfillOcr ?? false,
      argv: opts?.argv ?? null,
    });
    this.invalidateTags(["daemon"]);
    return JSON.parse(raw);
  }

  async daemonListJobs(includeRecent = true): Promise<{
    active: DaemonJobDto[];
    recent: DaemonJobDto[];
  }> {
    if (typeof this._transport.rpc !== "function") {
      return { active: [], recent: [] };
    }
    const raw = await this._transport.rpc({
      op: "job.list",
      include_recent: includeRecent,
    });
    return JSON.parse(raw);
  }

  async daemonCancelJob(
    jobId: string
  ): Promise<{ ok: boolean; status?: string; reason?: string }> {
    if (typeof this._transport.rpc !== "function") {
      return { ok: false, reason: "rpc_unavailable" };
    }
    const raw = await this._transport.rpc({
      op: "job.cancel",
      job_id: jobId,
    });
    this.invalidateTags(["daemon"]);
    return JSON.parse(raw);
  }

  private ocrPlanRefresh?: Promise<unknown>;
  private _ocrPlanSyncUnsupported = false;

  async daemonOcrUpgrades(key?: string): Promise<OcrUpgradesReportDto | null> {
    const plan = await this.readOcrPlan(key);
    if (key || !plan?.catalog_refresh_needed || this._ocrPlanSyncUnsupported) {
      return plan;
    }
    try {
      this.ocrPlanRefresh ??= this._executePfResult(
        ["engine", "sync-ocr-plan", "--json"],
        { timeoutMs: 300000 }
      ).finally(() => {
        this.ocrPlanRefresh = undefined;
      });
      await this.ocrPlanRefresh;
      return (await this.readOcrPlan()) ?? plan;
    } catch (err: unknown) {
      const errObj =
        err !== null && typeof err === "object"
          ? (err as {
              code?: unknown;
              message?: unknown;
              stderr?: unknown;
              stdout?: unknown;
            })
          : {};
      const detail = [errObj.message, errObj.stderr, errObj.stdout]
        .filter(
          (v): v is string => typeof v === "string" && v.trim().length > 0
        )
        .join(" ")
        .trim();
      const isRetiredOnNativeDaemon =
        errObj.code === "UNSUPPORTED_COMMAND" ||
        /\bUNSUPPORTED_COMMAND\b/i.test(detail);
      if (isRetiredOnNativeDaemon) {
        this._ocrPlanSyncUnsupported = true;
        return plan;
      }
      const isRuntimeOutdated =
        /invalid choice:\s*['"]?sync-ocr-plan|unrecognized arguments:.*sync-ocr-plan/i.test(
          detail
        );
      return {
        ...plan,
        refresh_error_code: isRuntimeOutdated
          ? "runtime_outdated"
          : "refresh_failed",
        refresh_error: detail.slice(0, 240) || "sync-ocr-plan failed",
      };
    }
  }

  private async readOcrPlan(
    key?: string
  ): Promise<OcrUpgradesReportDto | null> {
    if (typeof this._transport.rpc !== "function") {
      return null;
    }
    try {
      const raw = await this._transport.rpc({
        op: "ocr.upgrades",
        ...(key ? { key } : {}),
      });
      const parsed = JSON.parse(raw) as {
        ok?: boolean;
        data?: OcrUpgradesReportDto;
      };
      if (parsed?.ok && parsed.data) {
        return parsed.data;
      }
    } catch {
      // Non-blocking: fall back to probe summary when daemon RPC unavailable
    }
    return null;
  }

  async daemonClearOcrQuarantine(
    keys?: string[]
  ): Promise<{ cleared: number } | null> {
    if (typeof this._transport.rpc !== "function") {
      return null;
    }
    try {
      const raw = await this._transport.rpc({
        op: "ocr.upgrade_clear_quarantine",
        ...(keys ? { keys } : {}),
      });
      const parsed = JSON.parse(raw) as {
        ok?: boolean;
        data?: { cleared?: number };
      };
      if (parsed?.ok) {
        return { cleared: Number(parsed.data?.cleared ?? 0) };
      }
    } catch {
      // Non-blocking fallback
    }
    return null;
  }

  async daemonTriggerAutoEmbed(): Promise<boolean> {
    if (typeof this._transport.rpc !== "function") {
      return false;
    }
    try {
      const raw = await this._transport.rpc({
        op: "embed.trigger_auto",
      });
      const parsed = JSON.parse(raw) as { ok?: boolean };
      return Boolean(parsed?.ok);
    } catch {
      return false;
    }
  }

  async daemonRebuildPaperStructure(
    key: string,
    lazy = false
  ): Promise<{
    accepted?: boolean;
    coalesced?: boolean;
    reason?: string;
    job_id?: string;
    job?: DaemonJobDto;
  } | null> {
    if (typeof this._transport.rpc !== "function") {
      return null;
    }
    try {
      const raw = await this._transport.rpc({
        op: "ocr.rebuild_structure",
        key,
        lazy,
      });
      type RebuildPayload = {
        accepted?: boolean;
        coalesced?: boolean;
        reason?: string;
        job_id?: string;
        job?: DaemonJobDto;
      };
      const parsed = JSON.parse(raw) as RebuildPayload & {
        ok?: boolean;
        data?: RebuildPayload;
      };
      const payload = parsed?.ok && parsed.data ? parsed.data : parsed;
      if (payload && typeof payload.accepted === "boolean") {
        const jobId = payload.job_id ?? payload.job?.job_id;
        return {
          accepted: payload.accepted,
          ...(payload.coalesced !== undefined
            ? { coalesced: payload.coalesced }
            : {}),
          ...(payload.reason ? { reason: payload.reason } : {}),
          ...(jobId ? { job_id: jobId } : {}),
          ...(payload.job ? { job: payload.job } : {}),
        };
      }
    } catch {
      // Non-blocking fallback
    }
    return null;
  }

  async daemonAckNotice(noticeId: string): Promise<boolean> {
    if (typeof this._transport.rpc !== "function") return false;
    const raw = await this._transport.rpc({
      op: "notice.ack",
      notice_id: noticeId,
    });
    const parsed = JSON.parse(raw) as { acked?: boolean };
    return Boolean(parsed?.acked);
  }

  shutdownTransport(force = false): void {
    (
      this._transport as unknown as {
        shutdownDaemon?: (force?: boolean) => void;
      }
    )?.shutdownDaemon?.(force);
  }

  async shutdownTransportAsync(): Promise<void> {
    const t = this._transport as unknown as {
      shutdownDaemonAsync?: () => Promise<void>;
      shutdownDaemon?: () => void;
    };
    if (typeof t?.shutdownDaemonAsync === "function") {
      await t.shutdownDaemonAsync();
    } else {
      t?.shutdownDaemon?.();
    }
  }

  async runWithTransportSwap<T>(fn: () => Promise<T> | T): Promise<T> {
    const t = this._transport as unknown as {
      runWithDaemonSwap?: <R>(cb: () => Promise<R> | R) => Promise<R>;
      shutdownDaemonAsync?: () => Promise<void>;
      shutdownDaemon?: () => void;
    };
    if (typeof t?.runWithDaemonSwap === "function") {
      return await t.runWithDaemonSwap(fn);
    }
    await this.shutdownTransportAsync();
    return await fn();
  }

  hasDaemonRpc(): boolean {
    const t = this._transport as unknown as {
      rpc?: unknown;
      hasNativeDaemonRpc?: () => boolean;
    };
    if (typeof t?.hasNativeDaemonRpc === "function") {
      return t.hasNativeDaemonRpc();
    }
    return typeof t?.rpc === "function";
  }

  /**
   * In-process native Rust grounding (`native.ground.quote`) for a quote,
   * figure, or table against a paper's structured OCR artifacts.
   * Returns `null` cleanly when the daemon RPC is unavailable or errors.
   */
  async nativeGroundQuote(
    paperKey: string,
    query: string,
    opts?: NativeGroundQuoteOptions
  ): Promise<NativeGroundQuoteDto | null> {
    if (typeof this._transport.rpc !== "function") return null;
    const trimmedKey = String(paperKey ?? "").trim();
    const trimmedQuery = String(query ?? "").trim();
    if (!trimmedQuery || (!trimmedKey && !opts?.ocrDir?.trim())) return null;

    const payload: Record<string, unknown> = {
      op: "native.ground.quote",
    };
    if (opts?.vaultPath?.trim()) {
      payload.vault = opts.vaultPath.trim();
    }
    if (opts?.ocrDir?.trim()) {
      payload.ocr_dir = opts.ocrDir.trim();
    }
    if (trimmedKey) {
      payload.key = trimmedKey;
      payload.paper_key = trimmedKey;
    }
    const kind = opts?.kind ?? "quote";
    if (kind === "figure") {
      payload.figure_id = trimmedQuery;
    } else if (kind === "table") {
      payload.table_id = trimmedQuery;
    } else {
      payload.quote = trimmedQuery;
    }
    if (
      typeof opts?.pageHint === "number" &&
      Number.isFinite(opts.pageHint) &&
      opts.pageHint > 0
    ) {
      payload.page_hint = Math.trunc(opts.pageHint);
    }
    if (opts?.sectionHint?.trim()) {
      payload.section_hint = opts.sectionHint.trim();
    }
    if (typeof opts?.strictVerify === "boolean") {
      payload.strict_verify = opts.strictVerify;
    }

    try {
      const raw = await this._transport.rpc(payload, 5000);
      const parsed = JSON.parse(raw) as {
        ok?: unknown;
        data?: Partial<NativeGroundQuoteDto> | null;
      };
      if (
        !parsed ||
        parsed.ok !== true ||
        !parsed.data ||
        typeof parsed.data !== "object" ||
        !parsed.data.result ||
        typeof parsed.data.result !== "object"
      ) {
        return null;
      }
      return {
        ocr_dir: String(parsed.data.ocr_dir ?? ""),
        indexed_blocks: Number(parsed.data.indexed_blocks ?? 0),
        indexed_objects: Number(parsed.data.indexed_objects ?? 0),
        result: parsed.data.result as NativeGroundQuoteResultDto,
      };
    } catch {
      return null;
    }
  }

  /**
   * In-process native Rust Zotero discovery (`native.zotero.discover`).
   * Returns `null` cleanly when the daemon RPC is unavailable or errors.
   */
  async nativeZoteroDiscover(
    customPath?: string
  ): Promise<NativeZoteroDiscoverDto | null> {
    if (typeof this._transport.rpc !== "function") return null;
    const payload: Record<string, unknown> = {
      op: "native.zotero.discover",
    };
    const trimmed = customPath?.trim();
    if (trimmed) {
      payload.zotero_data_dir = trimmed;
      payload.zotero_dir = trimmed;
    }
    try {
      const raw = await this._transport.rpc(payload, 5000);
      const parsed = JSON.parse(raw) as {
        ok?: unknown;
        data?: Partial<NativeZoteroDiscoverDto> | null;
      };
      if (
        !parsed ||
        parsed.ok !== true ||
        !parsed.data ||
        typeof parsed.data !== "object"
      ) {
        return null;
      }
      return {
        found: parsed.data.found === true,
        location_status: String(parsed.data.location_status ?? "missing"),
        zotero_data_dir:
          typeof parsed.data.zotero_data_dir === "string"
            ? parsed.data.zotero_data_dir
            : null,
        sqlite_path:
          typeof parsed.data.sqlite_path === "string"
            ? parsed.data.sqlite_path
            : null,
        base_attachment_path:
          typeof parsed.data.base_attachment_path === "string"
            ? parsed.data.base_attachment_path
            : null,
        junction_path:
          typeof parsed.data.junction_path === "string"
            ? parsed.data.junction_path
            : null,
        target_dir:
          typeof parsed.data.target_dir === "string"
            ? parsed.data.target_dir
            : null,
      };
    } catch {
      return null;
    }
  }

  /**
   * In-process lock-free Rust Zotero collection hierarchy reader
   * (`native.zotero.collections`). Returns `null` cleanly when unavailable or errors.
   */
  async nativeZoteroCollections(
    zoteroDir?: string,
    libraryIds?: number[]
  ): Promise<NativeZoteroCollectionsDto | null> {
    if (typeof this._transport.rpc !== "function") return null;
    const payload: Record<string, unknown> = {
      op: "native.zotero.collections",
    };
    const trimmed = zoteroDir?.trim();
    if (trimmed) {
      payload.zotero_data_dir = trimmed;
      payload.zotero_dir = trimmed;
    }
    if (Array.isArray(libraryIds) && libraryIds.length > 0) {
      payload.library_ids = libraryIds;
    }
    try {
      const raw = await this._transport.rpc(payload, 8000);
      const parsed = JSON.parse(raw) as {
        ok?: unknown;
        data?: Partial<NativeZoteroCollectionsDto> | null;
      };
      if (
        !parsed ||
        parsed.ok !== true ||
        !parsed.data ||
        typeof parsed.data !== "object" ||
        !Array.isArray(parsed.data.collections)
      ) {
        return null;
      }
      return {
        found: parsed.data.found === true,
        snapshot_mode: String(parsed.data.snapshot_mode ?? "lock_free_ro"),
        zotero_data_dir: String(parsed.data.zotero_data_dir ?? ""),
        total_papers: Number(parsed.data.total_papers ?? 0),
        count: Number(parsed.data.count ?? parsed.data.collections.length),
        collections: parsed.data.collections,
      };
    } catch {
      return null;
    }
  }

  /**
   * Read OCR-only SDK capability (`sdk.ocr.capability`).
   * Returns `null` cleanly on older daemons or RPC errors.
   */
  async sdkOcrCapability(): Promise<SdkOcrCapabilityDto | null> {
    if (typeof this._transport.rpc !== "function") return null;
    try {
      const raw = await this._transport.rpc({ op: "sdk.ocr.capability" }, 8000);
      const parsed = JSON.parse(raw) as Partial<SdkOcrCapabilityDto> & {
        ok?: unknown;
      };
      if (
        !parsed ||
        typeof parsed !== "object" ||
        parsed.ok === false ||
        !("capability" in parsed)
      ) {
        return null;
      }
      return {
        registered_tools: Array.isArray(parsed.registered_tools)
          ? parsed.registered_tools.map((x) => String(x))
          : [],
        capability:
          parsed.capability && typeof parsed.capability === "object"
            ? parsed.capability
            : null,
      };
    } catch {
      return null;
    }
  }

  /**
   * Read OCR-only SDK providers (`sdk.ocr.providers`).
   * Returns `null` cleanly on older daemons or RPC errors.
   */
  async sdkOcrProviders(): Promise<SdkOcrRunResultDto | null> {
    if (typeof this._transport.rpc !== "function") return null;
    try {
      const raw = await this._transport.rpc({ op: "sdk.ocr.providers" }, 15000);
      const parsed = JSON.parse(raw) as Partial<SdkOcrRunResultDto> & {
        ok?: unknown;
      };
      if (
        !parsed ||
        typeof parsed !== "object" ||
        parsed.ok === false ||
        typeof parsed.status !== "string"
      ) {
        return null;
      }
      return parsed as SdkOcrRunResultDto;
    } catch {
      return null;
    }
  }

  /**
   * Execute OCR-only SDK doctor (`sdk.ocr.doctor`).
   * Returns `null` cleanly on older daemons or RPC errors.
   */
  async sdkOcrDoctor(): Promise<SdkOcrRunResultDto | null> {
    if (typeof this._transport.rpc !== "function") return null;
    try {
      const raw = await this._transport.rpc({ op: "sdk.ocr.doctor" }, 15000);
      const parsed = JSON.parse(raw) as Partial<SdkOcrRunResultDto> & {
        ok?: unknown;
      };
      if (
        !parsed ||
        typeof parsed !== "object" ||
        parsed.ok === false ||
        typeof parsed.status !== "string"
      ) {
        return null;
      }
      return parsed as SdkOcrRunResultDto;
    } catch {
      return null;
    }
  }

  /**
   * Read unified kernel runtime state (`kernel.state`).
   * Returns `null` cleanly on older daemons or RPC errors.
   */
  async kernelState(vault?: string): Promise<KernelStateDto | null> {
    if (typeof this._transport.rpc !== "function") return null;
    try {
      const resolvedVault =
        (typeof vault === "string" && vault.trim()) ||
        (typeof this._vaultPath === "string" && this._vaultPath.trim()) ||
        (typeof this._transport.getVaultPath === "function"
          ? this._transport.getVaultPath().trim()
          : "");
      const req: Record<string, unknown> = { op: "kernel.state" };
      if (resolvedVault) {
        req.vault = resolvedVault;
      }
      const raw = await this._transport.rpc(req, 5000);
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || parsed.ok === false) {
        return null;
      }
      const candidate =
        parsed.ok === true &&
        parsed.data &&
        typeof parsed.data === "object" &&
        !Array.isArray(parsed.data)
          ? (parsed.data as Record<string, unknown>)
          : parsed;
      if (
        !candidate.config_state ||
        typeof candidate.config_state !== "object" ||
        typeof candidate.recommended_action !== "string"
      ) {
        return null;
      }
      return candidate as KernelStateDto;
    } catch {
      return null;
    }
  }

  /**
   * Read native embedding engine availability (`native.embed.status`).
   * Returns `null` cleanly on older daemons or RPC errors.
   */
  async nativeEmbedStatus(): Promise<NativeEmbedStatusDto | null> {
    if (typeof this._transport.rpc !== "function") return null;
    try {
      const raw = await this._transport.rpc(
        { op: "native.embed.status" },
        5000
      );
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || parsed.ok === false) {
        return null;
      }
      const candidate =
        parsed.ok === true &&
        parsed.data &&
        typeof parsed.data === "object" &&
        !Array.isArray(parsed.data)
          ? (parsed.data as Record<string, unknown>)
          : parsed;
      if (typeof candidate.available !== "boolean") {
        return null;
      }
      return {
        ...candidate,
        available: candidate.available,
        program:
          typeof candidate.program === "string" ? candidate.program : undefined,
        running:
          typeof candidate.running === "boolean"
            ? candidate.running
            : undefined,
      };
    } catch {
      return null;
    }
  }

  /**
   * Run warm hybrid/vector/BM25 search via `native.embed.search` RPC.
   * Returns `null` cleanly when unavailable, unsupported, or failing.
   */
  async nativeEmbedSearch(
    query: string,
    opts: NativeEmbedSearchOptions = {}
  ): Promise<NativeEmbedSearchResultDto | null> {
    if (typeof this._transport.rpc !== "function") return null;
    const cleanQuery = String(query ?? "").trim();
    if (!cleanQuery) return null;
    const payload: Record<string, unknown> = {
      op: "native.embed.search",
      query: cleanQuery,
    };
    const transportVault =
      typeof this._transport.getVaultPath === "function"
        ? String(this._transport.getVaultPath() ?? "").trim()
        : "";
    const resolvedVault =
      opts.vault?.trim() || this._vaultPath || transportVault;
    if (resolvedVault) payload.vault = resolvedVault;
    if (opts.db) payload.db = opts.db;
    if (opts.mode) payload.mode = opts.mode;
    if (opts.docId) payload.doc_id = opts.docId;
    if (opts.kind) payload.kind = opts.kind;
    if (opts.modelDir) payload.model_dir = opts.modelDir;
    if (opts.model) payload.model = opts.model;
    if (opts.provider) payload.provider = opts.provider;
    if (opts.baseUrl) payload.base_url = opts.baseUrl;
    if (typeof opts.dim === "number") payload.dim = opts.dim;
    if (typeof opts.limit === "number") payload.limit = opts.limit;
    if (typeof opts.offset === "number") payload.offset = opts.offset;
    if (typeof opts.maxPerDoc === "number")
      payload.max_per_doc = opts.maxPerDoc;
    if (typeof opts.rewrite === "boolean") payload.rewrite = opts.rewrite;
    if (typeof opts.rerank === "boolean") payload.rerank = opts.rerank;
    try {
      const raw = await this._transport.rpc(payload, opts.timeoutMs ?? 8000);
      let topParsed: Record<string, unknown> | null = null;
      try {
        const p = JSON.parse(raw) as unknown;
        if (p && typeof p === "object" && !Array.isArray(p)) {
          topParsed = p as Record<string, unknown>;
        }
      } catch {
        // Handled by unwrapNativeEmbedEnvelope below
      }
      if (
        topParsed &&
        (topParsed.ok === false || topParsed.status === "failed")
      ) {
        const errObj =
          topParsed.error && typeof topParsed.error === "object"
            ? (topParsed.error as Record<string, unknown>)
            : null;
        const msg =
          typeof errObj?.message === "string" && errObj.message.trim()
            ? errObj.message.trim()
            : typeof topParsed.error === "string" && topParsed.error.trim()
              ? topParsed.error.trim()
              : "native.embed.search failed";
        const err = new Error(msg) as Error & { code?: string };
        if (typeof errObj?.code === "string" && errObj.code.trim()) {
          err.code = errObj.code.trim();
        }
        throw err;
      }
      const unwrapped = unwrapNativeEmbedEnvelope(raw);
      if (!unwrapped) {
        return null;
      }
      const rawHits = unwrapped.payload.hits;
      if (!Array.isArray(rawHits)) {
        return null;
      }
      const { payload: data, metrics } = unwrapped;
      const hits: NativeEmbedHitDto[] = rawHits
        .filter((h): h is Record<string, unknown> =>
          Boolean(h && typeof h === "object" && !Array.isArray(h))
        )
        .map((h) => ({
          doc_id: String(h.doc_id ?? ""),
          unit_id: String(h.unit_id ?? ""),
          kind: String(h.kind ?? "body"),
          section_path: String(h.section_path ?? ""),
          page: typeof h.page === "number" ? h.page : null,
          block_id: typeof h.block_id === "string" ? h.block_id : null,
          text: String(h.text ?? ""),
          score: typeof h.score === "number" ? h.score : 0,
          ...(typeof h.evidence_confidence === "number"
            ? { evidence_confidence: h.evidence_confidence }
            : {}),
          ...(typeof h.rrf_score === "number"
            ? { rrf_score: h.rrf_score }
            : {}),
          ...(typeof h.bm25_score === "number"
            ? { bm25_score: h.bm25_score }
            : {}),
          ...(typeof h.vec_score === "number"
            ? { vec_score: h.vec_score }
            : {}),
          ...(typeof h.bm25_rank === "number"
            ? { bm25_rank: h.bm25_rank }
            : {}),
          ...(typeof h.body_vec_rank === "number"
            ? { body_vec_rank: h.body_vec_rank }
            : {}),
          ...(typeof h.object_vec_rank === "number"
            ? { object_vec_rank: h.object_vec_rank }
            : {}),
          ...(Array.isArray(h.channels)
            ? { channels: h.channels.map((c) => String(c)) }
            : {}),
          ...(typeof h.query_intent === "string"
            ? { query_intent: h.query_intent }
            : {}),
          ...(h.metadata &&
          typeof h.metadata === "object" &&
          !Array.isArray(h.metadata)
            ? { metadata: h.metadata as Record<string, unknown> }
            : {}),
        }));
      const modeVal =
        typeof data.mode === "string"
          ? data.mode
          : typeof metrics.mode_effective === "string"
            ? metrics.mode_effective
            : String(opts.mode ?? "hybrid");
      const fallbackVal =
        data.fallback === true ||
        metrics.fallback === true ||
        modeVal.toLowerCase() === "fts_fallback";
      return {
        query: typeof data.query === "string" ? data.query : cleanQuery,
        mode: modeVal,
        expanded_variants: Array.isArray(data.expanded_variants)
          ? data.expanded_variants.map((v) => String(v))
          : [],
        hits,
        ...(fallbackVal ? { fallback: true } : {}),
        ...(typeof metrics.duration_ms === "number"
          ? { duration_ms: metrics.duration_ms }
          : typeof data.duration_ms === "number"
            ? { duration_ms: data.duration_ms }
            : {}),
        ...(typeof metrics.duration_us === "number"
          ? { duration_us: metrics.duration_us }
          : {}),
        ...(typeof metrics.mode_requested === "string"
          ? { mode_requested: metrics.mode_requested }
          : {}),
        ...(typeof metrics.mode_effective === "string"
          ? { mode_effective: metrics.mode_effective }
          : {}),
      };
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }
  }

  /**
   * Index units via warm `native.embed.index` RPC.
   * Returns `null` cleanly when unavailable, unsupported, or failing.
   */
  async nativeEmbedIndex(
    opts: NativeEmbedIndexOptions
  ): Promise<NativeEmbedIndexResultDto | null> {
    if (typeof this._transport.rpc !== "function") return null;
    const payload: Record<string, unknown> = { op: "native.embed.index" };
    if (opts.db) payload.db = opts.db;
    if (Array.isArray(opts.units)) payload.units = opts.units;
    if (opts.input) payload.input = opts.input;
    if (opts.modelDir) payload.model_dir = opts.modelDir;
    if (opts.model) payload.model = opts.model;
    if (opts.provider) payload.provider = opts.provider;
    if (opts.baseUrl) payload.base_url = opts.baseUrl;
    if (typeof opts.dim === "number") payload.dim = opts.dim;
    if (typeof opts.batchSize === "number") payload.batch_size = opts.batchSize;
    try {
      const raw = await this._transport.rpc(payload, opts.timeoutMs ?? 60000);
      const unwrapped = unwrapNativeEmbedEnvelope(raw);
      if (!unwrapped) return null;
      const { payload: data, metrics } = unwrapped;
      return {
        ...data,
        ...(typeof metrics.duration_ms === "number"
          ? { duration_ms: metrics.duration_ms }
          : {}),
        ...(typeof metrics.duration_us === "number"
          ? { duration_us: metrics.duration_us }
          : {}),
      };
    } catch {
      return null;
    }
  }

  /**
   * Query related documents via warm `native.embed.relations` RPC.
   * Returns `null` cleanly when unavailable, unsupported, or failing.
   */
  async nativeEmbedRelations(
    docId: string,
    opts: NativeEmbedRelationsOptions = {}
  ): Promise<NativeEmbedRelationsResultDto | null> {
    if (typeof this._transport.rpc !== "function") return null;
    const cleanDocId = String(docId ?? "").trim();
    if (!cleanDocId) return null;
    const payload: Record<string, unknown> = {
      op: "native.embed.relations",
      doc_id: cleanDocId,
    };
    if (opts.db) payload.db = opts.db;
    if (typeof opts.limit === "number") payload.limit = opts.limit;
    try {
      const raw = await this._transport.rpc(payload, opts.timeoutMs ?? 8000);
      const unwrapped = unwrapNativeEmbedEnvelope(raw);
      if (!unwrapped) {
        return null;
      }
      const rawRelations = unwrapped.payload.relations;
      if (!Array.isArray(rawRelations)) {
        return null;
      }
      const { payload: data, metrics } = unwrapped;
      const relations: NativeEmbedRelationHitDto[] = rawRelations
        .filter((r): r is Record<string, unknown> =>
          Boolean(r && typeof r === "object" && !Array.isArray(r))
        )
        .map((r) => ({
          ...r,
          doc_id: String(r.doc_id ?? ""),
          score: typeof r.score === "number" ? r.score : 0,
          ...(typeof r.unit_count === "number"
            ? { unit_count: r.unit_count }
            : {}),
        }));
      return {
        doc_id: typeof data.doc_id === "string" ? data.doc_id : cleanDocId,
        relations,
        ...(typeof metrics.duration_ms === "number"
          ? { duration_ms: metrics.duration_ms }
          : {}),
        ...(typeof metrics.duration_us === "number"
          ? { duration_us: metrics.duration_us }
          : {}),
      };
    } catch {
      return null;
    }
  }

  /**
   * Zero-spawn probe for companion `paperforge-trans` availability (`native.trans.status`).
   * Returns `null` cleanly on older daemons or RPC errors.
   */
  async nativeTransStatus(): Promise<NativeTransStatusDto | null> {
    if (typeof this._transport.rpc !== "function") return null;
    try {
      const raw = await this._transport.rpc(
        { op: "native.trans.status" },
        5000
      );
      const data = unwrapNativeRpcObject(raw);
      if (!data || typeof data.available !== "boolean") return null;
      return {
        ...data,
        available: data.available,
        program:
          typeof data.program === "string" || data.program === null
            ? data.program
            : undefined,
      };
    } catch {
      return null;
    }
  }

  /**
   * Fetch or compute live bilingual layout IR via `native.trans.layout`.
   * Returns `null` cleanly when unavailable, unsupported, or failing.
   */
  async nativeTransLayout(
    paperKey: string,
    opts: NativeTransLayoutOptions = {}
  ): Promise<NativeTransLayoutDto | null> {
    if (typeof this._transport.rpc !== "function") return null;
    const cleanKey = String(paperKey ?? "").trim();
    if (!cleanKey) return null;
    const transportVault =
      typeof this._transport.getVaultPath === "function"
        ? String(this._transport.getVaultPath() ?? "").trim()
        : "";
    const resolvedVault =
      opts.vault?.trim() || this._vaultPath || transportVault;
    const payload: Record<string, unknown> = {
      op: "native.trans.layout",
      paper_key: cleanKey,
    };
    if (resolvedVault) payload.vault = resolvedVault;
    if (Array.isArray(opts.pages) && opts.pages.length > 0) {
      payload.pages = opts.pages
        .map((p) => Number(p))
        .filter((p) => Number.isInteger(p) && p > 0);
    }
    if (opts.targetLang && opts.targetLang.trim()) {
      payload.target_lang = opts.targetLang.trim();
    }
    if (typeof opts.force === "boolean") {
      payload.force = opts.force;
    }
    try {
      const raw = await this._transport.rpc(payload, opts.timeoutMs ?? 120000);
      const data = unwrapNativeRpcObject(raw);
      if (!data) return null;
      const layoutRaw =
        data.layout &&
        typeof data.layout === "object" &&
        !Array.isArray(data.layout)
          ? (data.layout as NativeTransLayoutPayloadDto)
          : null;
      if (!layoutRaw) return null;
      return {
        ...data,
        cached: data.cached === true,
        paper_key:
          typeof data.paper_key === "string" && data.paper_key
            ? data.paper_key
            : cleanKey,
        target_lang:
          typeof data.target_lang === "string" && data.target_lang
            ? data.target_lang
            : opts.targetLang?.trim() || "zh",
        cache_path:
          typeof data.cache_path === "string" ? data.cache_path : undefined,
        layout: layoutRaw,
      };
    } catch {
      return null;
    }
  }

  private _lastTransError: {
    op: string;
    code?: string;
    message: string;
  } | null = null;

  /** Return the last daemon/transport error captured by any `native.trans.*` RPC. */
  getLastTransError(): { op: string; code?: string; message: string } | null {
    return this._lastTransError;
  }

  private async _transRpc(
    op: string,
    opts: NativeTransBaseOptions,
    timeoutMs: number,
    extra?: Record<string, unknown>
  ): Promise<{
    key: string;
    lang: string;
    data: Record<string, unknown> | null;
    error?: string;
    errorCode?: string;
  } | null> {
    this._lastTransError = null;
    if (typeof this._transport.rpc !== "function") return null;
    const key = String(opts?.paperKey ?? "").trim();
    if (!key) return null;
    const lang = opts.targetLang?.trim() || "zh";
    const vault =
      opts.vault?.trim() ||
      this._vaultPath ||
      String(this._transport.getVaultPath?.() ?? "").trim();
    const payload: Record<string, unknown> = { op, paper_key: key, ...extra };
    if (vault) payload.vault = vault;
    if (opts.pdfPath?.trim()) payload.pdf_path = opts.pdfPath.trim();
    if (opts.targetLang?.trim()) payload.target_lang = lang;
    if (opts.sourceLang?.trim()) payload.source_lang = opts.sourceLang.trim();
    const extractErr = (
      obj: Record<string, unknown>
    ): { code?: string; message?: string } => {
      const errField = obj.error;
      let code: string | undefined;
      let message: string | undefined;
      if (
        errField &&
        typeof errField === "object" &&
        !Array.isArray(errField)
      ) {
        const rec = errField as Record<string, unknown>;
        if (typeof rec.code === "string" && rec.code.trim()) {
          code = rec.code.trim();
        }
        if (typeof rec.message === "string" && rec.message.trim()) {
          message = rec.message.trim();
        }
      } else if (typeof errField === "string" && errField.trim()) {
        message = errField.trim();
      }
      if (!code && typeof obj.code === "string" && obj.code.trim()) {
        code = obj.code.trim();
      }
      if (!message && typeof obj.message === "string" && obj.message.trim()) {
        message = obj.message.trim();
      }
      return { code, message };
    };
    const fail = (message?: string, code?: string) => {
      const msg = (message || "").trim();
      if (msg || code) {
        this._lastTransError = {
          op,
          ...(code ? { code } : {}),
          message: msg || code || "Daemon RPC failed",
        };
      }
      return {
        key,
        lang,
        data: null,
        ...(msg ? { error: msg } : {}),
        ...(code ? { errorCode: code } : {}),
      };
    };
    try {
      const raw = await this._transport.rpc(
        payload,
        opts.timeoutMs ?? timeoutMs
      );
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return fail("Invalid JSON response from daemon");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return fail("Unexpected response envelope from daemon");
      }
      const top = parsed as Record<string, unknown>;
      if (top.ok === false) {
        const { code, message } = extractErr(top);
        return fail(message, code);
      }
      const isPaperStatus = op === "native.trans.paper_status";
      if (
        top.ok === true &&
        top.data &&
        typeof top.data === "object" &&
        !Array.isArray(top.data)
      ) {
        const data = top.data as Record<string, unknown>;
        if (data.ok === false) {
          const dErr = extractErr(data);
          const tErr = extractErr(top);
          return fail(dErr.message || tErr.message, dErr.code || tErr.code);
        }
        if (data.status === "failed" && !isPaperStatus) {
          const dErr = extractErr(data);
          return fail(dErr.message, dErr.code);
        }
        if (
          data.status === "failed" &&
          typeof data.error === "string" &&
          data.error.trim()
        ) {
          this._lastTransError = { op, message: data.error.trim() };
        }
        return { key, lang, data };
      }
      if (top.status === "failed" && !isPaperStatus) {
        const { code, message } = extractErr(top);
        return fail(message, code);
      }
      return { key, lang, data: top };
    } catch (err) {
      const code =
        typeof (err as { code?: unknown })?.code === "string"
          ? (err as { code: string }).code.trim() || undefined
          : undefined;
      const message = (
        err instanceof Error
          ? err.message
          : String((err as { message?: unknown })?.message ?? err ?? "")
      ).trim();
      return fail(message || "RPC transport error", code);
    }
  }

  /** Zero-spawn <1ms translation status probe (`native.trans.paper_status`). */
  async nativeTransPaperStatus(
    opts: NativeTransBaseOptions
  ): Promise<NativeTransPaperStatusDto | null> {
    const r = await this._transRpc("native.trans.paper_status", opts, 5000);
    const d = r?.data;
    const s = d?.status as string;
    if (
      !r ||
      !d ||
      !["none", "queued", "translating", "done", "failed", "stale"].includes(s)
    ) {
      return null;
    }
    return {
      status: s as NativeTransPaperStatusState,
      paper_key: (d.paper_key as string) || r.key,
      target_lang: (d.target_lang as string) || r.lang,
      cache_path: d.cache_path as string | undefined,
      cache_bytes: d.cache_bytes as number | undefined,
      has_trans_bin: d.has_trans_bin === true,
      has_api_key: d.has_api_key === true,
      ...(typeof d.has_ocr_bundle === "boolean"
        ? { has_ocr_bundle: d.has_ocr_bundle }
        : {}),
      ...(typeof d.ocr_bundle_missing === "boolean"
        ? { ocr_bundle_missing: d.ocr_bundle_missing }
        : {}),
      ...(typeof d.keyless === "boolean" ? { keyless: d.keyless } : {}),
      ...(typeof d.cache_incomplete === "boolean"
        ? { cache_incomplete: d.cache_incomplete }
        : {}),
      ...(typeof d.missing_units === "number"
        ? { missing_units: d.missing_units }
        : {}),
      ...(typeof d.tasks_hit === "number" ? { tasks_hit: d.tasks_hit } : {}),
      ...(typeof d.tasks_total === "number"
        ? { tasks_total: d.tasks_total }
        : {}),
      page_count: d.page_count as number | undefined,
      job_id: d.job_id as string | undefined,
      progress_pct: d.progress_pct as number | undefined,
      stage: d.stage as string | undefined,
      error: typeof d.error === "string" ? d.error : undefined,
    };
  }

  /** Enqueue a `translate` job on `supervisor.rs` (`native.trans.start`). */
  async nativeTransStart(
    opts: NativeTransBaseOptions & { force?: boolean }
  ): Promise<NativeTransStartDto | null> {
    const r = await this._transRpc(
      "native.trans.start",
      opts,
      15000,
      typeof opts.force === "boolean" ? { force: opts.force } : undefined
    );
    const d = r?.data;
    const job_id = d?.job_id;
    if (!r || !d || typeof job_id !== "string" || !job_id) return null;
    return {
      job_id,
      status: d.status === "translating" ? "translating" : "queued",
      ...(typeof d.coalesced === "boolean" ? { coalesced: d.coalesced } : {}),
      paper_key: (d.paper_key as string) || r.key,
      target_lang: (d.target_lang as string) || r.lang,
    };
  }

  /** Pure in-RAM PDF composition via `native.trans.render` (zero disk PDF). */
  async nativeTransRender(
    opts: NativeTransBaseOptions & { fontPreset?: string }
  ): Promise<NativeTransRenderDto | null> {
    const extra = opts.fontPreset?.trim()
      ? { font_preset: opts.fontPreset.trim() }
      : undefined;
    const r = await this._transRpc("native.trans.render", opts, 120000, extra);
    const d = r?.data;
    const clean =
      typeof d?.pdf_base64 === "string" ? d.pdf_base64.replace(/\s+/g, "") : "";
    if (!r || !d || !clean) return null;
    let pdf_bytes: Uint8Array | null = null;
    if (typeof Buffer !== "undefined" && Buffer.from) {
      const b = Buffer.from(clean, "base64");
      pdf_bytes = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    } else if (typeof atob === "function") {
      const bin = atob(clean);
      pdf_bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    }
    if (!pdf_bytes?.byteLength) return null;
    return {
      paper_key: (d.paper_key as string) || r.key,
      target_lang: (d.target_lang as string) || r.lang,
      pdf_bytes,
      bytes: typeof d.bytes === "number" ? d.bytes : pdf_bytes.byteLength,
      cache_bytes: d.cache_bytes as number | undefined,
      elapsed_ms: d.elapsed_ms as number | undefined,
      source: d.source as string | undefined,
      cache_incomplete: d.cache_incomplete === true,
      missing_units:
        typeof d.missing_units === "number" ? d.missing_units : undefined,
      tasks_hit: typeof d.tasks_hit === "number" ? d.tasks_hit : undefined,
      tasks_total:
        typeof d.tasks_total === "number" ? d.tasks_total : undefined,
      warning: typeof d.warning === "string" ? d.warning : undefined,
    };
  }

  /** Resolve or generate a translated PDF via legacy `native.trans.pdf`. */
  async nativeTransPdf(
    opts: NativeTransPdfOptions
  ): Promise<NativeTransPdfDto | null> {
    const extra: Record<string, unknown> = {};
    if (typeof opts.force === "boolean") extra.force = opts.force;
    if (opts.provider?.trim()) extra.provider = opts.provider.trim();
    if (opts.baseUrl?.trim()) extra.base_url = opts.baseUrl.trim();
    if (opts.model?.trim()) extra.model = opts.model.trim();
    const r = await this._transRpc("native.trans.pdf", opts, 600000, extra);
    const d = r?.data;
    const pdfPath = typeof d?.pdf_path === "string" ? d.pdf_path.trim() : "";
    if (!r || !d || !pdfPath) return null;
    return {
      ...d,
      cached: d.cached === true,
      paper_key: (d.paper_key as string) || r.key,
      target_lang: (d.target_lang as string) || r.lang,
      pdf_path: pdfPath,
      size_bytes: typeof d.size_bytes === "number" ? d.size_bytes : 0,
      elapsed_ms: typeof d.elapsed_ms === "number" ? d.elapsed_ms : undefined,
    };
  }

  /** Probe reconstructible XML/HTML/Bundle sources (`native.reconstruct.status`). */
  async reconstructStatus(
    paperKey: string,
    opts?: {
      vault?: string;
      targetLang?: string;
      target_lang?: string;
      timeoutMs?: number;
    }
  ): Promise<NativeReconstructStatusDto | null> {
    if (typeof this._transport.rpc !== "function") return null;
    const key = String(paperKey ?? "").trim();
    if (!key) return null;
    const vault =
      opts?.vault?.trim() ||
      this._vaultPath ||
      String(this._transport.getVaultPath?.() ?? "").trim();
    const payload: Record<string, unknown> = {
      op: "native.reconstruct.status",
      paper_key: key,
    };
    if (vault) payload.vault = vault;
    const targetLang = (opts?.targetLang ?? opts?.target_lang ?? "").trim();
    if (targetLang) payload.target_lang = targetLang;
    try {
      const data = unwrapNativeRpcObject(
        await this._transport.rpc(payload, opts?.timeoutMs ?? 5000)
      );
      if (!data || typeof data.available !== "boolean") return null;
      return {
        ...data,
        available: data.available,
        paper_key:
          typeof data.paper_key === "string" && data.paper_key
            ? data.paper_key
            : key,
      };
    } catch {
      return null;
    }
  }

  /** Render reflowable HTML reader + structure via `native.reconstruct.render`. */
  async reconstructRender(
    paperKey: string,
    opts: NativeReconstructRenderOptions = {}
  ): Promise<NativeReconstructRenderDto | null> {
    if (typeof this._transport.rpc !== "function") return null;
    const key = String(paperKey ?? "").trim();
    if (!key) return null;
    const vault =
      opts.vault?.trim() ||
      this._vaultPath ||
      String(this._transport.getVaultPath?.() ?? "").trim();
    const payload: Record<string, unknown> = {
      op: "native.reconstruct.render",
      paper_key: key,
      embed: opts.embed ?? true,
    };
    if (vault) payload.vault = vault;
    if (opts.layout) payload.layout = opts.layout;
    if (opts.target_lang?.trim()) payload.target_lang = opts.target_lang.trim();
    if (typeof opts.force === "boolean") payload.force = opts.force;
    try {
      const data = unwrapNativeRpcObject(
        await this._transport.rpc(payload, opts.timeoutMs ?? 60000)
      );
      if (!data || typeof data.html !== "string" || !data.html) return null;
      return {
        ...data,
        paper_key:
          typeof data.paper_key === "string" && data.paper_key
            ? data.paper_key
            : key,
        source_kind:
          typeof data.source_kind === "string" ? data.source_kind : "bundle",
        html: data.html,
      };
    } catch {
      return null;
    }
  }

  /**
   * Zero-spawn probe for companion `paperforge-fetch` & Chrome session readiness
   * (`native.fetch.status`). Returns `null` cleanly on older daemons or RPC errors.
   */
  async nativeFetchStatus(): Promise<NativeFetchStatusDto | null> {
    if (typeof this._transport.rpc !== "function") return null;
    try {
      const raw = await this._transport.rpc(
        { op: "native.fetch.status" },
        5000
      );
      const data = unwrapNativeRpcObject(raw);
      if (!data || typeof data.available !== "boolean") return null;
      return {
        ...data,
        available: data.available,
        program:
          typeof data.program === "string" || data.program === null
            ? data.program
            : undefined,
        chrome_session_ready:
          typeof data.chrome_session_ready === "boolean"
            ? data.chrome_session_ready
            : undefined,
      };
    } catch {
      return null;
    }
  }

  /**
   * Dispatch Chrome-backed literature acquisition via `native.fetch.run`
   * (writes back to Zotero and optionally triggers single-paper incremental sync).
   * Returns `null` cleanly when unavailable, unsupported, or failing.
   */
  async nativeFetchRun(
    query: string,
    opts: NativeFetchRunOptions = {}
  ): Promise<NativeFetchRunDto | null> {
    if (typeof this._transport.rpc !== "function") return null;
    const cleanQuery = String(query ?? "").trim();
    if (!cleanQuery) return null;
    const transportVault =
      typeof this._transport.getVaultPath === "function"
        ? String(this._transport.getVaultPath() ?? "").trim()
        : "";
    const resolvedVault =
      opts.vault?.trim() || this._vaultPath || transportVault;
    const payload: Record<string, unknown> = {
      op: "native.fetch.run",
      query: cleanQuery,
    };
    if (resolvedVault) payload.vault = resolvedVault;
    if (opts.zoteroCollection && opts.zoteroCollection.trim()) {
      payload.zotero_collection = opts.zoteroCollection.trim();
    }
    if (typeof opts.autoSync === "boolean") {
      payload.auto_sync = opts.autoSync;
    }
    if (opts.orgFolderId && opts.orgFolderId.trim()) {
      payload.org_folder_id = opts.orgFolderId.trim();
    }
    if (opts.targetZoteroKey && opts.targetZoteroKey.trim()) {
      payload.target_zotero_key = opts.targetZoteroKey.trim();
    }
    if (typeof opts.browser === "boolean") {
      payload.browser = opts.browser;
    }
    if (typeof opts.interactive === "boolean") {
      payload.interactive = opts.interactive;
    }
    if (typeof opts.ensurePdf === "boolean") {
      payload.ensure_pdf = opts.ensurePdf;
    }
    try {
      const raw = await this._transport.rpc(payload, opts.timeoutMs ?? 180000);
      const unwrapped = unwrapNativeRpcWithError(raw);
      if (!unwrapped) return null;
      if (!unwrapped.ok) {
        return {
          ok: false,
          error_code: unwrapped.error_code,
          error_message: unwrapped.error_message,
          query: cleanQuery,
          zotero_collection: opts.zoteroCollection?.trim() ?? null,
          auto_sync: opts.autoSync ?? true,
          synced: false,
          fetch: {
            ok: false,
            status: unwrapped.error_code,
            code: unwrapped.error_code,
            error: unwrapped.error_message,
            ...(unwrapped.details ?? {}),
          },
        };
      }
      const data = unwrapped.data;
      const fetchObj =
        data.fetch &&
        typeof data.fetch === "object" &&
        !Array.isArray(data.fetch)
          ? (data.fetch as Record<string, unknown>)
          : {};
      const syncObj =
        data.sync && typeof data.sync === "object" && !Array.isArray(data.sync)
          ? (data.sync as Record<string, unknown>)
          : undefined;
      return {
        ...data,
        query:
          typeof data.query === "string" && data.query
            ? data.query
            : cleanQuery,
        zotero_collection:
          typeof data.zotero_collection === "string" ||
          data.zotero_collection === null
            ? data.zotero_collection
            : (opts.zoteroCollection?.trim() ?? null),
        auto_sync:
          typeof data.auto_sync === "boolean"
            ? data.auto_sync
            : (opts.autoSync ?? true),
        synced: data.synced === true,
        resolved_zotero_key:
          typeof data.resolved_zotero_key === "string" ||
          data.resolved_zotero_key === null
            ? data.resolved_zotero_key
            : undefined,
        assigned_folder_id:
          typeof data.assigned_folder_id === "string" ||
          data.assigned_folder_id === null
            ? data.assigned_folder_id
            : undefined,
        local_pdf_archived:
          typeof data.local_pdf_archived === "boolean"
            ? data.local_pdf_archived
            : undefined,
        local_pdf_path:
          typeof data.local_pdf_path === "string" ||
          data.local_pdf_path === null
            ? data.local_pdf_path
            : undefined,
        zotero_status:
          typeof data.zotero_status === "string" || data.zotero_status === null
            ? data.zotero_status
            : undefined,
        zotero_offline:
          typeof data.zotero_offline === "boolean"
            ? data.zotero_offline
            : undefined,
        fetch: fetchObj,
        ...(syncObj ? { sync: syncObj } : {}),
      };
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : String(err || "RPC error");
      const rawCode = rejectionCode(err);
      const code = rawCode
        ? rawCode.toUpperCase()
        : /timed?\s*out|timeout/i.test(msg)
          ? "TIMEOUT"
          : "RPC_ERROR";
      return {
        ok: false,
        error_code: code,
        error_message: msg,
        query: cleanQuery,
        zotero_collection: opts.zoteroCollection?.trim() ?? null,
        auto_sync: opts.autoSync ?? true,
        synced: false,
        fetch: {
          ok: false,
          status: code,
          code,
          error: msg,
        },
      };
    }
  }

  private async _rpcData(
    op: string,
    extra: Record<string, unknown> = {},
    timeoutMs = 10000
  ): Promise<Record<string, unknown> | null> {
    if (typeof this._transport.rpc !== "function") return null;
    const reqId = this._nextRpcReqId();
    const startedAt = Date.now();
    runtimeLogger.debug("rpc", "start", `RPC ${op} started`, {
      req_id: reqId,
      meta: { op, timeout_ms: timeoutMs },
    });
    try {
      const payload: Record<string, unknown> = { op };
      for (const [k, v] of Object.entries(extra)) {
        if (v !== undefined) payload[k] = v;
      }
      const res = unwrapNativeRpcObject(
        await this._transport.rpc(payload, timeoutMs)
      );
      runtimeLogger.debug("rpc", "finish", `RPC ${op} finished`, {
        req_id: reqId,
        duration_ms: Date.now() - startedAt,
        meta: { op, ok: res !== null },
      });
      return res;
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : String(err || "RPC error");
      const rawCode = rejectionCode(err);
      const code = rawCode
        ? rawCode.toUpperCase()
        : /timed?\s*out|timeout/i.test(msg)
          ? "TIMEOUT"
          : "RPC_ERROR";
      runtimeLogger.error("rpc", "error", `RPC ${op} failed: ${msg}`, {
        req_id: reqId,
        duration_ms: Date.now() - startedAt,
        code,
        meta: { op },
      });
      return null;
    }
  }

  private async _rpcDataWithError(
    op: string,
    extra: Record<string, unknown> = {},
    timeoutMs = 10000
  ): Promise<UnwrappedNativeRpcResult | null> {
    if (typeof this._transport.rpc !== "function") return null;
    const reqId = this._nextRpcReqId();
    const startedAt = Date.now();
    runtimeLogger.debug("rpc", "start", `RPC ${op} started`, {
      req_id: reqId,
      meta: { op, timeout_ms: timeoutMs },
    });
    const payload: Record<string, unknown> = { op };
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined) payload[k] = v;
    }
    try {
      const raw = await this._transport.rpc(payload, timeoutMs);
      const res = unwrapNativeRpcWithError(raw);
      if (res && !res.ok) {
        runtimeLogger.error(
          "rpc",
          "error",
          `RPC ${op} returned error: ${res.error_message || res.error_code || "error"}`,
          {
            req_id: reqId,
            duration_ms: Date.now() - startedAt,
            code: res.error_code || "RPC_ERROR",
            meta: { op },
          }
        );
      } else {
        runtimeLogger.debug("rpc", "finish", `RPC ${op} finished`, {
          req_id: reqId,
          duration_ms: Date.now() - startedAt,
          meta: { op, ok: Boolean(res?.ok) },
        });
      }
      return res;
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : String(err || "RPC error");
      const rawCode = rejectionCode(err);
      const code = rawCode
        ? rawCode.toUpperCase()
        : /timed?\s*out|timeout/i.test(msg)
          ? "TIMEOUT"
          : "RPC_ERROR";
      runtimeLogger.error("rpc", "error", `RPC ${op} failed: ${msg}`, {
        req_id: reqId,
        duration_ms: Date.now() - startedAt,
        code,
        meta: { op },
      });
      return { ok: false, error_code: code, error_message: msg };
    }
  }

  /** Fetch live model list via daemon `native.provider.models` (zero CORS).
   * Returns structured `{ ok: false, error_code, error, models: [], total: 0, elapsed_ms: 0 }`
   * when the RPC fails instead of silently collapsing errors to `null`. */
  async nativeProviderModels(opts: {
    baseUrl: string;
    service: "trans" | "embed";
    apiKey?: string;
    timeoutMs?: number;
  }): Promise<NativeProviderModelsDto | null> {
    const res = await this._rpcDataWithError(
      "native.provider.models",
      {
        base_url: opts.baseUrl.trim(),
        service: opts.service,
        api_key: opts.apiKey?.trim() || undefined,
      },
      opts.timeoutMs ?? 12000
    );
    if (!res) return null;
    if (!res.ok) {
      return {
        models: [],
        total: 0,
        elapsed_ms: 0,
        ok: false,
        error_code: res.error_code ?? "RPC_ERROR",
        error: res.error_message ?? "Failed to fetch provider models",
      };
    }
    const d = res.data;
    if (!d || !Array.isArray(d.models)) {
      return {
        models: [],
        total: 0,
        elapsed_ms: 0,
        ok: false,
        error_code: "MALFORMED_RESPONSE",
        error: "Provider models response did not include a models list",
      };
    }
    const models = d.models.filter((m): m is string => typeof m === "string");
    return {
      models,
      total: typeof d.total === "number" ? d.total : models.length,
      elapsed_ms: typeof d.elapsed_ms === "number" ? d.elapsed_ms : 0,
      ok: true,
    };
  }

  /** Lightweight connectivity probe via daemon `native.provider.test`. */
  async nativeProviderTest(opts: {
    service: "trans" | "embed" | "ocr" | "easyscholar";
    provider?: string;
    baseUrl?: string;
    model?: string;
    apiKey?: string;
    timeoutMs?: number;
  }): Promise<NativeProviderTestDto | null> {
    const d = await this._rpcData(
      "native.provider.test",
      {
        service: opts.service,
        provider: opts.provider?.trim() || undefined,
        base_url: opts.baseUrl?.trim() || undefined,
        model: opts.model?.trim() || undefined,
        api_key: opts.apiKey?.trim() || undefined,
      },
      opts.timeoutMs ?? 15000
    );
    if (!d || typeof d.reachable !== "boolean") return null;
    return {
      reachable: d.reachable,
      latency_ms: typeof d.latency_ms === "number" ? d.latency_ms : 0,
      message: typeof d.message === "string" ? d.message : "",
      model_count:
        typeof d.model_count === "number" ? d.model_count : undefined,
    };
  }

  /** Cached institutional school directory (`native.fetch.schools`). */
  async nativeFetchSchools(): Promise<{
    schools: NativeFetchSchoolDto[];
  } | null> {
    const d = await this._rpcData("native.fetch.schools", {}, 10000);
    if (!d || !Array.isArray(d.schools)) return null;
    return { schools: d.schools as NativeFetchSchoolDto[] };
  }

  /** Compact network, WebVPN, Chrome & key readiness (`native.fetch.diagnostics`). */
  async nativeFetchDiagnostics(): Promise<NativeFetchDiagnosticsDto | null> {
    const d = await this._rpcData("native.fetch.diagnostics", {}, 12000);
    if (!d || typeof d.available !== "boolean") return null;
    return d as unknown as NativeFetchDiagnosticsDto;
  }

  /** Tail redacted daemon runtime logs (`logs.tail`). */
  async logsTail(params?: {
    limit?: number;
    level?: string;
    component?: string;
    since_ms?: number;
    req_id?: string;
  }): Promise<Record<string, unknown> | null> {
    return this._rpcData(
      "logs.tail",
      {
        limit: params?.limit,
        level: params?.level,
        component: params?.component,
        since_ms: params?.since_ms,
        req_id: params?.req_id,
      },
      10000
    );
  }

  /** Collect a redacted daemon diagnostics bundle (`diagnostics.bundle`). */
  async diagnosticsBundle(params?: {
    include_vault_stats?: boolean;
    limit?: number;
  }): Promise<Record<string, unknown> | null> {
    return this._rpcData(
      "diagnostics.bundle",
      {
        include_vault_stats: params?.include_vault_stats,
        limit: params?.limit,
      },
      15000
    );
  }

  /** Detect institution/WebVPN/publisher settings from a pasted URL (`native.fetch.detect_url`). */
  async fetchDetectUrl(url: string): Promise<Record<string, unknown> | null> {
    return this._rpcData(
      "native.fetch.detect_url",
      { url: String(url ?? "").trim() },
      10000
    );
  }

  /** Extended fetch diagnostics with optional live WebVPN verification (`native.fetch.diagnostics`). */
  async fetchDiagnostics(params?: {
    live_verify?: boolean;
    probe_url?: string;
  }): Promise<Record<string, unknown> | null> {
    return this._rpcData(
      "native.fetch.diagnostics",
      {
        live_verify: params?.live_verify,
        probe_url: params?.probe_url?.trim() || undefined,
      },
      15000
    );
  }

  /** Persist institutional & publisher fetch settings (`native.fetch.configure`). */
  async nativeFetchConfigure(
    cfg: NativeFetchConfigureOpts
  ): Promise<Record<string, unknown> | null> {
    return this._rpcData(
      "native.fetch.configure",
      cfg as Record<string, unknown>,
      10000
    );
  }

  /** Launch detached Chrome for WebVPN / publisher SSO cookie capture (`native.fetch.login`). */
  async nativeFetchLogin(
    kind: "webvpn" | "publisher" = "webvpn"
  ): Promise<{ launched: boolean; kind: string; error?: string } | null> {
    const d = await this._rpcData("native.fetch.login", { kind }, 10000);
    if (!d || typeof d.launched !== "boolean") return null;
    return {
      launched: d.launched,
      kind: typeof d.kind === "string" ? d.kind : kind,
      ...(typeof d.error === "string" && d.error.trim()
        ? { error: d.error.trim() }
        : {}),
    };
  }

  /** Federated 6-source fuzzy paper search (`native.fetch.search`) via standalone paperforge-fetch. */
  async nativeFetchSearch(
    query: string,
    opts?: {
      limit?: number;
      oaOnly?: boolean;
      sort?: string;
      timeoutMs?: number;
    }
  ): Promise<{
    ok?: boolean;
    error_code?: string;
    error_message?: string;
    query: string;
    count: number;
    elapsed_ms: number;
    hits: Array<{
      doi?: string;
      pmid?: string;
      pmcid?: string;
      arxiv_id?: string;
      title: string;
      authors?: string[];
      year?: number;
      journal?: string;
      venue?: string;
      is_oa?: boolean;
      availability?: string;
      landing_url?: string;
      oa_pdf_url?: string;
      sources?: string[];
    }>;
  } | null> {
    const q = String(query ?? "").trim();
    if (!q) return null;
    const payload: Record<string, unknown> = {
      query: q,
      limit: opts?.limit ?? 6,
    };
    const v = this._orgVaultParam();
    if (v) payload.vault = v;
    if (opts?.oaOnly) payload.oa_only = true;
    if (opts?.sort) payload.sort = opts.sort;
    const unwrapped = await this._rpcDataWithError(
      "native.fetch.search",
      payload,
      opts?.timeoutMs ?? 20000
    );
    if (!unwrapped) return null;
    if (!unwrapped.ok) {
      return {
        ok: false,
        error_code: unwrapped.error_code,
        error_message: unwrapped.error_message,
        query: q,
        count: 0,
        elapsed_ms: 0,
        hits: [],
      };
    }
    const d = unwrapped.data;
    if (!Array.isArray(d.hits)) return null;
    return {
      ok: true,
      query: typeof d.query === "string" ? d.query : q,
      count: Number(d.count ?? d.hits.length),
      elapsed_ms: Number(d.elapsed_ms ?? 0),
      hits: d.hits as Array<{
        doi?: string;
        pmid?: string;
        pmcid?: string;
        arxiv_id?: string;
        title: string;
        authors?: string[];
        year?: number;
        journal?: string;
        venue?: string;
        is_oa?: boolean;
        availability?: string;
        landing_url?: string;
        oa_pdf_url?: string;
        sources?: string[];
      }>,
    };
  }

  /** Launch detached Chrome one-shot publisher unlock (`native.fetch.unlock`). */
  async nativeFetchUnlock(opts: {
    url?: string;
    doi?: string;
    actionId?: string;
    channel?: string;
    wait?: boolean;
    timeoutSecs?: number;
  }): Promise<{
    ok?: boolean;
    error_code?: string;
    error_message?: string;
    launched: boolean;
    completed?: boolean;
    unlocked?: boolean;
    error?: string;
    result?: Record<string, unknown>;
  } | null> {
    const payload: Record<string, unknown> = {};
    if (opts.url?.trim()) payload.url = opts.url.trim();
    if (opts.doi?.trim()) payload.doi = opts.doi.trim();
    if (opts.actionId?.trim()) payload.action_id = opts.actionId.trim();
    if (opts.channel?.trim()) payload.channel = opts.channel.trim();
    if (typeof opts.wait === "boolean") payload.wait = opts.wait;
    if (typeof opts.timeoutSecs === "number")
      payload.timeout_secs = opts.timeoutSecs;
    if (Object.keys(payload).length === 0) return null;
    const rpcTimeout = opts.wait
      ? Math.max(30000, (opts.timeoutSecs ?? 180) * 1000 + 15000)
      : 10000;
    const unwrapped = await this._rpcDataWithError(
      "native.fetch.unlock",
      payload,
      rpcTimeout
    );
    if (!unwrapped) return null;
    if (!unwrapped.ok) {
      return {
        ok: false,
        launched: false,
        error_code: unwrapped.error_code,
        error_message: unwrapped.error_message,
        error: unwrapped.error_message,
      };
    }
    const d = unwrapped.data;
    if (typeof d.launched !== "boolean") return null;
    return {
      ok: true,
      launched: d.launched,
      ...(typeof d.completed === "boolean" ? { completed: d.completed } : {}),
      ...(typeof d.unlocked === "boolean" ? { unlocked: d.unlocked } : {}),
      ...(d.result && typeof d.result === "object"
        ? { result: d.result as Record<string, unknown> }
        : {}),
      ...(typeof d.error === "string" && d.error.trim()
        ? { error: d.error.trim() }
        : {}),
    };
  }

  private _orgVaultParam(vault?: string): string | undefined {
    const v =
      vault?.trim() ||
      this._vaultPath ||
      (typeof this._transport.getVaultPath === "function"
        ? String(this._transport.getVaultPath() ?? "").trim()
        : "");
    return v || undefined;
  }

  private _parseOrgTree(raw: unknown): OrgTreeDto | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const d = raw as Record<string, unknown>;
    if (!Array.isArray(d.folders)) return null;
    const rawCounts =
      d.counts && typeof d.counts === "object"
        ? (d.counts as Record<string, unknown>)
        : {};
    const rawMembers =
      d.memberships &&
      typeof d.memberships === "object" &&
      !Array.isArray(d.memberships)
        ? (d.memberships as Record<string, unknown>)
        : {};
    const memberships: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(rawMembers)) {
      if (Array.isArray(v)) memberships[k] = v.map(String);
    }
    return {
      folders: d.folders as OrgFolderDto[],
      memberships,
      counts: {
        total: Number(rawCounts.total ?? 0),
        uncategorized: Number(rawCounts.uncategorized ?? 0),
        missing_pdf: Number(rawCounts.missing_pdf ?? 0),
      },
    };
  }

  /** Fetch Literature Organizer folder hierarchy, memberships & smart counts (`org.tree`). */
  async orgTree(vault?: string): Promise<OrgTreeDto | null> {
    const v = this._orgVaultParam(vault);
    return this._cachedRead(
      `org:tree:${v ?? ""}`,
      10_000,
      async () => {
        const d = await this._rpcData("org.tree", { vault: v }, 10000);
        return this._parseOrgTree(d);
      },
      ["org", "library"],
      (res) => res !== null
    );
  }

  /** Create a project folder or subfolder in `paperforge.db` (`org.folder.create`). */
  async orgFolderCreate(opts: {
    name: string;
    parent_id?: string | null;
    color?: string;
    vault?: string;
  }): Promise<OrgFolderMutationDto | null> {
    const d = await this._rpcData(
      "org.folder.create",
      {
        vault: this._orgVaultParam(opts.vault),
        name: opts.name.trim(),
        parent_id: opts.parent_id ?? null,
        color: opts.color ?? "",
      },
      10000
    );
    if (!d) return null;
    const folder = (
      d.folder && typeof d.folder === "object" ? d.folder : d
    ) as OrgFolderDto;
    if (!folder || typeof folder.id !== "string") return null;
    this.invalidateTags(["org", "library"]);
    return {
      folder,
      tree: this._parseOrgTree(d.tree) ?? undefined,
    };
  }

  /** Rename or recolor a project folder and re-project Frontmatter `projects:` (`org.folder.rename`). */
  async orgFolderRename(opts: {
    id: string;
    name: string;
    color?: string;
    vault?: string;
  }): Promise<OrgFolderMutationDto | null> {
    const d = await this._rpcData(
      "org.folder.rename",
      {
        vault: this._orgVaultParam(opts.vault),
        folder_id: opts.id,
        name: opts.name.trim(),
        color: opts.color,
      },
      10000
    );
    if (!d) return null;
    const folder = (
      d.folder && typeof d.folder === "object" ? d.folder : d
    ) as OrgFolderDto;
    if (!folder || typeof folder.id !== "string") return null;
    this.invalidateTags(["org", "library"]);
    return {
      folder,
      updated_notes:
        typeof d.updated_notes === "number" ? d.updated_notes : undefined,
      tree: this._parseOrgTree(d.tree) ?? undefined,
    };
  }

  /** Delete a project folder (cascades memberships only; never deletes papers) (`org.folder.delete`). */
  async orgFolderDelete(
    id: string,
    vault?: string
  ): Promise<OrgFolderDeleteDto | null> {
    const d = await this._rpcData(
      "org.folder.delete",
      { vault: this._orgVaultParam(vault), folder_id: id },
      10000
    );
    if (!d) return null;
    this.invalidateTags(["org", "library"]);
    return {
      deleted_ids: Array.isArray(d.deleted_ids)
        ? d.deleted_ids.map(String)
        : [id],
      updated_notes:
        typeof d.updated_notes === "number" ? d.updated_notes : undefined,
      tree: this._parseOrgTree(d.tree) ?? undefined,
    };
  }

  /** Batch-assign or remove papers in a project folder and sync Frontmatter `projects:` (`org.assign`). */
  async orgAssign(opts: {
    folder_id: string;
    add_keys?: string[];
    remove_keys?: string[];
    vault?: string;
  }): Promise<OrgAssignResultDto | null> {
    const d = await this._rpcData(
      "org.assign",
      {
        vault: this._orgVaultParam(opts.vault),
        folder_id: opts.folder_id,
        add_keys: opts.add_keys ?? [],
        remove_keys: opts.remove_keys ?? [],
      },
      15000
    );
    if (!d) return null;
    this.invalidateTags(["org", "library"]);
    return {
      folder_id: typeof d.folder_id === "string" ? d.folder_id : opts.folder_id,
      added: Number(d.added ?? 0),
      removed: Number(d.removed ?? 0),
      updated_notes:
        typeof d.updated_notes === "number" ? d.updated_notes : undefined,
      tree: this._parseOrgTree(d.tree) ?? undefined,
    };
  }

  /**
   * Fast Zero-Python Zotero data directory + collections detector.
   * Tries the in-process `native.zotero.collections` RPC first and falls back
   * transparently to `["zotero", "detect", ...]` when unsupported or unavailable.
   */
  async zoteroDetect(customPath?: string): Promise<ZoteroDetectDto> {
    const native = await this.nativeZoteroCollections(customPath);
    if (native !== null) {
      return {
        found: native.found === true && Array.isArray(native.collections),
        zotero_dir: String(native.zotero_data_dir ?? ""),
        total_papers: Number(native.total_papers ?? 0),
        collections: Array.isArray(native.collections)
          ? native.collections
          : [],
      };
    }

    const argv = ["zotero", "detect"];
    if (customPath && customPath.trim()) {
      argv.push("--path", customPath.trim());
    }
    argv.push("--json");
    const data = await this._executePfResult<Partial<ZoteroDetectDto>>(argv, {
      timeoutMs: 15000,
    });
    return {
      found: data?.found === true && Array.isArray(data.collections),
      zotero_dir: String(data?.zotero_dir ?? ""),
      total_papers: Number(data?.total_papers ?? 0),
      collections: Array.isArray(data?.collections) ? data!.collections : [],
    };
  }

  /** Live provider probe returning detected dimension & latency (`embed test-connection --json`). */
  async embedTestConnection(): Promise<{
    model: string;
    base_url: string;
    dimension: number;
    latency_ms: number;
  }> {
    return this._executePfResult(["embed", "test-connection", "--json"], {
      timeoutMs: 35000,
    });
  }

  /** Probe local Ollama or OpenAI-compatible `/models` for embedding candidates. */
  async embedListModels(baseUrl?: string): Promise<{
    source: string;
    base_url: string;
    reachable: boolean;
    models: string[];
    embedding_models: string[];
    error?: string;
  }> {
    const argv = ["embed", "list-models"];
    if (baseUrl?.trim()) argv.push("--base-url", baseUrl.trim());
    argv.push("--json");
    return this._executePfResult(argv, { timeoutMs: 12000 });
  }

  /** Quick OCR token & endpoint connectivity probe (`ocr test-connection --json`). */
  async ocrTestConnection(): Promise<{
    passed: boolean;
    level: number;
    error?: string;
    fix?: string;
  }> {
    return this._executePfResult(["ocr", "test-connection", "--json"], {
      timeoutMs: 35000,
    });
  }

  /** Native `<5ms` Rust MCP vault config merge (`mcp-install`). */
  async mcpInstall(
    platform: string,
    binaryPath?: string
  ): Promise<{
    installed: boolean;
    created_new: boolean;
    platform: string;
    vault: string;
    binary_path: string;
    target_file: string;
    target_relpath: string;
    toml_snippet?: string;
  }> {
    const argv = ["mcp-install", "--platform", platform];
    if (binaryPath && binaryPath.trim())
      argv.push("--binary", binaryPath.trim());
    return this._executePfResult(argv, { timeoutMs: 10000 });
  }

  /** Native `<5ms` Rust MCP config snippet generator (`mcp-config`). */
  async mcpConfig(
    platform: string,
    binaryPath?: string
  ): Promise<{
    platform: string;
    vault: string;
    binary_path: string;
    target_file: string;
    target_relpath: string;
    config_snippet: Record<string, unknown>;
    toml_snippet?: string;
  }> {
    const argv = ["mcp-config", "--platform", platform];
    if (binaryPath && binaryPath.trim())
      argv.push("--binary", binaryPath.trim());
    return this._executePfResult(argv, { timeoutMs: 10000 });
  }

  /** Native `<5ms` zero-vault-pollution Agent self-onboarding prompt generator (`agent-onboarding`). */
  async agentOnboarding(
    lang = "zh",
    binaryPath?: string
  ): Promise<{
    vault: string;
    binary_path: string;
    binary_exists: boolean;
    mcp_args: string[];
    skill_source_dir: string;
    skill_source_exists: boolean;
    self_check_template: string;
    prompt: string;
  }> {
    const argv = ["agent-onboarding", "--lang", lang];
    if (binaryPath && binaryPath.trim())
      argv.push("--binary", binaryPath.trim());
    return this._executePfResult(argv, { timeoutMs: 10000 });
  }

  /** Sync machine-wide `~/.paperforge/skills/paperforge` Hub from packaged Python runtime. */
  async skillSyncHub(): Promise<{
    hub_dir?: string;
    hub_updated?: boolean;
    updated?: number;
  }> {
    const raw = await this._executeRaw(["skill", "sync-hub", "--json"], {
      timeoutMs: 20000,
    });
    return JSON.parse(raw);
  }

  /** Fast Rust auto-update across all registered external Agent Skill copies (`skill-sync-all`). */
  async skillSyncAll(): Promise<{
    hub_exists?: boolean;
    ok?: boolean;
    errors?: string[];
    hub_digest?: string;
    hub_dir?: string;
    updated?: number;
    up_to_date?: number;
    customized_preserved?: number;
    pruned?: number;
    total_registered?: number;
  }> {
    return this._executePfResult(["skill-sync-all"], { timeoutMs: 10000 });
  }

  /**
   * Real-time Poki-style Agent presence (`agent-sessions --vault <vault> --json`),
   * with fast non-blocking fallback to `~/.paperforge/state/agent-sessions.json`
   * when daemon RPC isn't active yet.
   */
  async getAgentSessions(
    vaultPath?: string
  ): Promise<AgentPresenceSnapshotDto> {
    const trimmedVault = vaultPath?.trim() || "";
    return this._cachedRead(
      `agent-sessions:${trimmedVault}`,
      5_000,
      async () => {
        const transportAny = this._transport as unknown as {
          hasNativeDaemonRpc?: () => boolean;
        };
        const isNodeTransportWithoutNativeDaemon =
          typeof transportAny.hasNativeDaemonRpc === "function" &&
          !transportAny.hasNativeDaemonRpc();

        if (!isNodeTransportWithoutNativeDaemon) {
          const argv = ["agent-sessions"];
          if (trimmedVault) {
            argv.push("--vault", trimmedVault);
          }
          argv.push("--json");
          try {
            const data = await this._executePfResult<unknown>(argv, {
              timeoutMs: 5000,
            });
            return normalizeAgentPresenceSnapshot(data, vaultPath);
          } catch {
            // Fall through to fast non-blocking state-file fallback
          }
        }
        return readAgentSessionsFallback(vaultPath);
      },
      ["agent"]
    );
  }

  /** Inspect OCR source conflicts with structured per-paper diagnostics. */
  async ocrConflicts(keys?: string[]): Promise<{
    total: number;
    stale_reconciled?: string[];
    conflicts: Array<{
      zotero_key: string;
      title: string;
      conflict_kind:
        | "pdf_selection_conflict"
        | "fingerprint_drift"
        | "content_mismatch";
      current_pdf_name: string;
      current_pdf_path: string;
      current_pages: number;
      recorded_pdf_name: string;
      recorded_pages: number;
      note_path: string;
      recommended_action: "accept_existing" | "lock_pdf" | "re_ocr";
      candidates: Array<{
        locator: string;
        filename: string;
        pages: number;
        path?: string;
        pdf_role?: "main_candidate" | "uncertain" | "supplementary";
        is_supplementary?: boolean;
        role_confidence?: number;
        role_model_version?: string;
      }>;
    }>;
  }> {
    const argv = ["ocr", "conflicts"];
    if (keys && keys.length > 0) {
      argv.push(...keys);
    }
    argv.push("--json");
    return this._executePfResult(argv, { timeoutMs: 20000 });
  }

  /** Resolve a single OCR source conflict (accept_existing, lock_pdf, or re_ocr). */
  async ocrResolveConflict(
    key: string,
    action: "accept_existing" | "lock_pdf" | "re_ocr",
    locator = ""
  ): Promise<{
    zotero_key: string;
    action: string;
    resolved: boolean;
    source_issue: string;
  }> {
    const argv = ["ocr", "resolve-conflict", key, "--action", action];
    if (locator) {
      argv.push("--locator", locator);
    }
    argv.push("--json");
    return this._executePfResult(argv, { timeoutMs: 20000 });
  }
}

/** A doctor PFResult that ran to completion but found failing checks:
 *  ok:false, no error, data.checks present. Anything else is not a report. */
function parseDoctorReport(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      ok?: unknown;
      error?: unknown;
      data?: { checks?: unknown } | null;
    };
    if (
      parsed.ok === false &&
      (parsed.error === null || parsed.error === undefined) &&
      parsed.data &&
      Array.isArray(parsed.data.checks)
    ) {
      return { ...(parsed.data as Record<string, unknown>), ok: false };
    }
  } catch {
    /* not JSON */
  }
  return null;
}
