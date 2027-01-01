/**
 * Unified user-facing feedback & error translation layer.
 *
 * Enforces the 3-tier Obsidian notification hierarchy:
 * 1. Translates raw technical errors / Python tracebacks / daemon error codes
 *    into calm, plain-language localized messages via `t(...)`.
 * 2. Localizes Rust daemon `notice.push` frames by semantic `code` (so the
 *    daemon never dictates user-facing natural language) and prevents duplicate
 *    toasts when an inline surface (e.g., Express onboarding) already owns UI.
 */

import { getActiveLang, t } from "../i18n";
import { redactSensitiveText } from "./runtime-logger";

export interface DaemonNoticePayload {
  notice_id?: string;
  code?: string;
  level?: string;
  title?: string;
  detail?: string;
}

export interface FormattedNotice {
  message: string;
  durationMs: number;
}

/** Extract the single most informative error line from a multi-line traceback or stderr dump. */
export function extractConciseErrorLine(raw: unknown): string {
  const text =
    raw instanceof Error
      ? raw.message
      : typeof raw === "string"
        ? raw
        : raw != null
          ? String(raw)
          : "";
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (
      line.startsWith("Traceback (") ||
      line.startsWith('File "') ||
      /^[\^~]+$/.test(line)
    ) {
      continue;
    }
    return line.replace(/\s+/g, " ").slice(0, 180);
  }
  return lines[lines.length - 1].replace(/\s+/g, " ").slice(0, 180);
}

/**
 * Convert raw exceptions, HTTP statuses, or daemon error strings into calm,
 * plain-language localized text for inline banners and notices.
 */
export function formatHumanError(
  rawErr: unknown,
  fallbackKey?: string
): string {
  const concise = extractConciseErrorLine(rawErr);
  const lower = concise.toLowerCase();

  if (lower.includes("daemon shut down")) {
    return t("err_human_daemon_restarting");
  }
  if (
    lower.includes("no_python") ||
    lower.includes("python worker runtime not installed") ||
    lower.includes("runtime not installed")
  ) {
    return t("err_human_no_python");
  }
  if (
    lower.includes("zotero_db_unreadable") ||
    lower.includes("database is locked") ||
    lower.includes("sqlite_busy")
  ) {
    return t("err_human_zotero_locked");
  }
  if (lower.includes("vault_upgrade_barrier_active")) {
    return t("err_human_upgrade_barrier");
  }
  if (
    lower.includes("config.migration_required") ||
    lower.includes("migration_required")
  ) {
    return t("err_human_config_migration_required");
  }
  if (
    lower.includes("api key not configured") ||
    lower.includes("api_key_not_configured") ||
    lower.includes("missing api key") ||
    lower.includes("no api key")
  ) {
    return t("err_human_api_key_missing");
  }
  if (
    lower.includes("401") ||
    lower.includes("unauthorized") ||
    lower.includes("invalid_api_key") ||
    lower.includes("invalid token") ||
    lower.includes("authentication")
  ) {
    return t("err_human_auth_invalid");
  }
  if (
    lower.includes("429") ||
    lower.includes("rate limit") ||
    lower.includes("quota") ||
    lower.includes("insufficient") ||
    lower.includes("balance")
  ) {
    return t("err_human_quota_exceeded");
  }
  const namedModelMatch = concise.match(
    /model\s+['"`“]([^'"`”\n]{1,80})['"`”]\s+(?:not\s+found|does\s+not\s+exist)/i
  );
  if (namedModelMatch?.[1]) {
    return t("err_human_model_not_found_named").replace(
      "{model}",
      namedModelMatch[1].trim()
    );
  }
  if (
    lower.includes("404") ||
    lower.includes("model_not_found") ||
    /model\b.*not\s+found/i.test(concise)
  ) {
    return t("err_human_model_not_found");
  }
  if (
    lower.includes("paperforge command timed out") ||
    lower.includes("paperforge job.stream rpc timed out")
  ) {
    return t("err_human_local_timeout");
  }
  const zh = getActiveLang() === "zh";
  if (
    lower.includes("lock_timeout") ||
    lower.includes("lock timeout") ||
    lower.includes("write.lock") ||
    lower.includes("write lock") ||
    lower.includes("acquire lock") ||
    lower.includes("could not acquire") ||
    lower.includes("failed to acquire")
  ) {
    return zh
      ? "另一项文献库操作正在进行（写入锁超时），请稍候几秒再试。"
      : "Another library operation is still writing (lock timeout). Please wait a few seconds and retry.";
  }
  if (
    lower.includes("no version manifest") ||
    lower.includes("unknown version label") ||
    lower.includes("version artifact not found") ||
    lower.includes("version_not_found") ||
    lower.includes("version_restore_failed") ||
    lower.includes("no backup found") ||
    lower.includes("version_conflict")
  ) {
    return zh
      ? "未找到可用的历史版本备份或版本记录已变化，请刷新后重试。"
      : "Version backup was not found or version metadata changed. Refresh and retry.";
  }
  if (
    lower.includes("memory_revision_conflict") ||
    lower.includes("revision conflict") ||
    lower.includes("stale revision")
  ) {
    return zh
      ? "记忆卡已被其他窗口更新，请刷新后再保存。"
      : "This memory card was updated elsewhere. Refresh before saving again.";
  }
  if (
    lower.includes("no memory backup") ||
    lower.includes("memory_backup") ||
    lower.includes("memory_not_found") ||
    lower.includes("memory_corrupt") ||
    lower.includes("invalid memory")
  ) {
    return zh
      ? "阅读记忆记录暂时不可用或备份缺失，请刷新后重试。"
      : "Reading memory data or backup is unavailable. Refresh and retry.";
  }
  if (
    lower.includes("annotation_not_found") ||
    lower.includes("annotation not found") ||
    lower.includes("invalid_annotation") ||
    lower.includes("invalid annotation") ||
    lower.includes("annotation_conflict") ||
    lower.includes("annotation_write_failed")
  ) {
    return zh
      ? "批注数据未能保存或目标批注已不存在，请刷新后重试。"
      : "Annotation could not be saved or no longer exists. Refresh and retry.";
  }
  if (
    lower.includes("os error 10061") ||
    lower.includes("actively refused") ||
    (lower.includes("tcp connect error") && lower.includes("10061"))
  ) {
    return t("err_human_local_conn_refused");
  }
  if (
    lower.includes("etimedout") ||
    lower.includes("timed out") ||
    lower.includes("timeout") ||
    lower.includes("econnrefused") ||
    lower.includes("enotfound") ||
    lower.includes("econnreset") ||
    lower.includes("os error 10060") ||
    lower.includes("os error 10054") ||
    lower.includes("network") ||
    lower.includes("connectionerror") ||
    lower.includes("failed to fetch")
  ) {
    return t("err_human_network");
  }
  if (
    lower.includes("permissionerror") ||
    lower.includes("eacces") ||
    lower.includes("eperm") ||
    lower.includes("ebusy") ||
    lower.includes("file locked") ||
    lower.includes("access is denied")
  ) {
    return t("err_human_file_locked");
  }
  if (lower.includes("enoent") || lower.includes("no such file")) {
    return t("err_human_file_missing");
  }

  if (concise) {
    if (/^exit code \d+$/i.test(concise) && fallbackKey) {
      return `${t(fallbackKey)} (${concise})`;
    }
    return concise;
  }
  return fallbackKey ? t(fallbackKey) : t("err_human_generic");
}

function localizedJobKind(kind: string): string {
  switch (kind) {
    case "ocr":
      return t("daemon_job_kind_ocr");
    case "embed":
      return t("daemon_job_kind_embed");
    case "sync":
      return t("daemon_job_kind_sync");
    case "upgrade.heal":
      return t("daemon_job_kind_upgrade_heal");
    case "setup":
      return t("daemon_job_kind_setup");
    case "runtime.install":
    case "runtime.update":
      return t("daemon_job_kind_runtime");
    default:
      return kind || t("daemon_job_kind_generic");
  }
}

/**
 * Localize and deduplicate a Rust daemon `notice.push` event.
 * Returns `null` when the notice should be suppressed (e.g., already handled
 * inline by Express onboarding).
 */
export function formatDaemonNotice(
  payload: DaemonNoticePayload,
  opts?: { suppressRuntimeInstall?: boolean }
): FormattedNotice | null {
  const code = String(payload.code ?? "").trim();
  const level = String(payload.level ?? "info").trim();
  const rawTitle = String(payload.title ?? "").trim();
  const rawDetail = String(payload.detail ?? "").trim();
  const durationMs = level === "warning" || level === "error" ? 8000 : 5000;

  if (code === "runtime.install.done") {
    if (opts?.suppressRuntimeInstall) return null;
    return {
      message: t("daemon_notice_runtime_install_done"),
      durationMs: 5000,
    };
  }
  if (code === "runtime.install.failed") {
    if (opts?.suppressRuntimeInstall) return null;
    const detail = rawDetail ? formatHumanError(rawDetail) : "";
    const msg = detail
      ? t("daemon_notice_runtime_install_failed_detail").replace(
          "{detail}",
          detail
        )
      : t("daemon_notice_runtime_install_failed");
    return { message: msg, durationMs: 8000 };
  }
  if (code === "job.upgrade.heal.done") {
    return {
      message: t("daemon_notice_upgrade_heal_done"),
      durationMs: 5000,
    };
  }
  if (code.startsWith("job.") && code.endsWith(".failed")) {
    const kind = code.slice("job.".length, -".failed".length);
    const kindLabel = localizedJobKind(kind);
    const detail = rawDetail ? formatHumanError(rawDetail) : "";
    const msg = detail
      ? t("daemon_notice_job_failed_detail")
          .replace("{kind}", kindLabel)
          .replace("{detail}", detail)
      : t("daemon_notice_job_failed").replace("{kind}", kindLabel);
    return { message: msg, durationMs: 8000 };
  }

  if (!rawTitle) return null;
  const cleanDetail = rawDetail ? extractConciseErrorLine(rawDetail) : "";
  return {
    message: cleanDetail ? `${rawTitle}: ${cleanDetail}` : rawTitle,
    durationMs,
  };
}

/** Classify sync failures blocked by vault upgrade/heal so callers can route
 * to the upgrade/organization card instead of a generic retry-sync dead end. */
export function classifyVaultUpgradeSyncError(
  code?: string | null,
  message?: string | null
): "upgrade_required" | "healing_pending" | null {
  const c = String(code ?? "")
    .trim()
    .toLowerCase();
  const m = String(message ?? "");
  const ml = m.toLowerCase();
  if (
    c === "vault.upgrade_required" ||
    c === "vault_upgrade_required" ||
    ml.includes("vault.upgrade_required") ||
    ml.includes("vault_upgrade_required") ||
    /vault requires upgrade before syncing/i.test(m)
  ) {
    return "upgrade_required";
  }
  if (
    c === "vault.healing_in_progress" ||
    c === "vault_healing_in_progress" ||
    ml.includes("vault.healing_in_progress") ||
    ml.includes("vault_healing_in_progress") ||
    /background healing is still pending|upgrade --heal/i.test(m)
  ) {
    return "healing_pending";
  }
  return null;
}

/** Translate real backend daemon/worker `phase` codes into clear user-facing labels. */
export function formatLiveTaskPhase(
  kind: string,
  phase?: string | null,
  current?: number,
  total?: number,
  detail?: string | null
): string {
  const p = String(phase ?? "").trim();
  const cleanDetail = String(detail ?? "").trim();
  if (kind === "sync" || kind === "cli_sync") {
    switch (p) {
      case "starting":
        return t("phase_sync_starting");
      case "read_zotero":
        return t("phase_sync_read_zotero");
      case "sync_notes":
        return t("phase_sync_notes");
      case "build_index":
        return t("phase_sync_build_index");
      case "verify_library":
        if (/^\d+$/.test(cleanDetail) && Number(cleanDetail) > 0) {
          return t("phase_sync_verify_count").replace("{count}", cleanDetail);
        }
        return t("phase_sync_verify");
      case "reconcile":
      case "done":
        return t("phase_sync_reconcile");
      default:
        return current && total && total > 0
          ? `${t("activity_syncing")} (${current}/${total})`
          : t("phase_sync_starting");
    }
  }
  if (kind.startsWith("runtime")) {
    switch (p) {
      case "downloading_uv":
        return t("phase_rt_uv");
      case "installing_python":
        return t("phase_rt_python");
      case "downloading_wheel":
        return t("phase_rt_wheel");
      case "installing_paperforge":
        return t("phase_rt_install");
      case "verifying_runtime":
      case "done":
        return t("phase_rt_verify");
      default:
        return current && total && total > 0
          ? `${t("activity_runtime_updating")} (${current}/${total})`
          : t("activity_runtime_updating");
    }
  }
  if (kind === "upgrade.heal") {
    const healLabels: Record<string, string> = {
      scan_library: "phase_heal_scan",
      backfill_ocr: "phase_heal_backfill",
      normalize_workspaces: "phase_heal_normalize",
      reconcile_index: "phase_heal_reconcile",
      verify_vault: "phase_heal_verify",
    };
    const base = healLabels[p]
      ? t(healLabels[p])
      : current && total && total > 0
        ? `${t("daemon_job_kind_upgrade_heal")} (${current}/${total})`
        : t("daemon_job_kind_upgrade_heal");
    if (/^\d+\/\d+$/.test(cleanDetail) && !base.includes(cleanDetail)) {
      return `${base} (${cleanDetail})`;
    }
    return base;
  }
  return p || localizedJobKind(kind);
}

/** Format compact elapsed duration string (e.g. `6s`, `1m 12s`). */
export function formatElapsedDuration(
  startedAtMs: number,
  nowMs: number = Date.now()
): string {
  const totalSecs = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  if (totalSecs < 60) return `${totalSecs}s`;
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return `${mins}m ${secs}s`;
}

/**
 * Normalize a pasted API key / Token by removing zero-width characters,
 * internal line breaks/tabs, surrounding quotes, and a leading `Bearer ` prefix.
 */
export function sanitizeApiKeyInput(raw: string): string {
  let out = String(raw ?? "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[\r\n\t]+/g, "")
    .trim();

  for (let i = 0; i < 4; i++) {
    const prev = out;
    if (
      (out.startsWith('"') && out.endsWith('"') && out.length >= 2) ||
      (out.startsWith("'") && out.endsWith("'") && out.length >= 2) ||
      (out.startsWith("`") && out.endsWith("`") && out.length >= 2)
    ) {
      out = out.slice(1, -1).trim();
    }
    if (/^bearer\s+/i.test(out)) {
      out = out.replace(/^bearer\s+/i, "").trim();
    }
    if (out === prev) break;
  }
  return out;
}

export type ActionableErrorId =
  | "ocr_token_missing"
  | "ocr_token_invalid"
  | "ocr_quota_exhausted"
  | "webvpn_expired"
  | "publisher_antibot"
  | "fetch_no_entitlement"
  | "daemon_missing_or_blocked"
  | "daemon_version_mismatch"
  | "network_timeout_or_proxy"
  | "zotero_not_running"
  | "vault_duplicate_or_nested"
  | "unknown";

export type ActionableErrorActionKind =
  | "open_quick_key"
  | "open_settings_tab"
  | "run_webvpn_verify"
  | "retry_action"
  | "import_offline_daemon"
  | "run_health_scan"
  | "open_feedback_modal"
  | "open_quick_guide"
  | "copy_diagnostics";

export interface ActionableErrorAction {
  label: string;
  kind: ActionableErrorActionKind;
  targetTab?: string;
  primary?: boolean;
}

export interface ActionableError {
  id: ActionableErrorId;
  title: string;
  summary: string;
  dataSafetyNote: string;
  rawDetail: string;
  retryable: boolean;
  actions: ActionableErrorAction[];
}

const DEFAULT_DATA_SAFETY_NOTE = "你的 Zotero 文献、PDF 与手写笔记均未受影响。";

function extractErrorCode(err: unknown): string {
  if (!err || typeof err !== "object") return "";
  const obj = err as Record<string, unknown>;
  for (const key of ["code", "error_code", "errorCode", "status"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
    if (typeof val === "number" && Number.isFinite(val)) return String(val);
  }
  return "";
}

/**
 * Classify a runtime error into one of 12 calm, actionable Chinese error cards
 * with honest data-safety notes, redacted raw details, and concrete next steps.
 */
export function resolveActionableError(
  err: unknown,
  context?: { action?: string; engine?: string }
): ActionableError {
  const code = extractErrorCode(err);
  const fullText =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : err != null
          ? (() => {
              try {
                return JSON.stringify(err);
              } catch {
                return String(err);
              }
            })()
          : "";
  const combined = [code, fullText].filter(Boolean).join(" ").trim();
  const lower = combined.toLowerCase();
  const rawDetail = redactSensitiveText(
    extractConciseErrorLine(combined || err)
  ).slice(0, 360);

  const actionLower = String(context?.action ?? "").toLowerCase();
  const engineLower = String(context?.engine ?? "").toLowerCase();
  const isOcrContext =
    actionLower.includes("ocr") ||
    actionLower.includes("parse") ||
    engineLower.includes("paddle") ||
    engineLower.includes("mineru") ||
    engineLower.includes("ocr") ||
    lower.includes("paddle") ||
    lower.includes("mineru") ||
    lower.includes("ocr_token") ||
    lower.includes("ocr token");

  // 1. Vault duplicate / nested / upgrade barrier
  if (
    lower.includes("vault_duplicate") ||
    lower.includes("duplicate vault") ||
    lower.includes("vault_nested") ||
    lower.includes("nested vault") ||
    lower.includes("already inside a vault") ||
    lower.includes("vault_upgrade_barrier_active") ||
    lower.includes("duplicate_vault") ||
    lower.includes("nested_vault") ||
    /重复库|嵌套库|vault\s*嵌套|重复\s*vault/.test(combined)
  ) {
    return {
      id: "vault_duplicate_or_nested",
      title: "检测到重复或嵌套文献库目录",
      summary:
        "当前仓库结构可能存在嵌套的 Obsidian 库、重复同步目录或未完成的库升级标记。请先运行环境检查定位具体目录，避免写入到错误位置。",
      dataSafetyNote: DEFAULT_DATA_SAFETY_NOTE,
      rawDetail,
      retryable: false,
      actions: [
        { label: "运行环境自检", kind: "run_health_scan", primary: true },
        { label: "查看排查指南", kind: "open_quick_guide" },
        { label: "复制诊断信息", kind: "copy_diagnostics" },
      ],
    };
  }

  // 2. Zotero not running / DB locked
  if (
    lower.includes("zotero_not_running") ||
    lower.includes("zotero not running") ||
    lower.includes("zotero_db_unreadable") ||
    lower.includes("database is locked") ||
    lower.includes("sqlite_busy") ||
    lower.includes("23119") ||
    lower.includes("zotero offline") ||
    /zotero\s*未运行|zotero\s*数据库被锁定/.test(combined)
  ) {
    return {
      id: "zotero_not_running",
      title: "无法连接到 Zotero 或数据库正忙",
      summary:
        "请确认 Zotero 桌面端已启动且未停留在备份/导出弹窗中。如果刚完成批量导入，请稍等几秒后重试。",
      dataSafetyNote: DEFAULT_DATA_SAFETY_NOTE,
      rawDetail,
      retryable: true,
      actions: [
        { label: "重试", kind: "retry_action", primary: true },
        { label: "运行环境自检", kind: "run_health_scan" },
      ],
    };
  }

  // 3. Daemon version mismatch (check before daemon missing)
  if (
    lower.includes("daemon_version_mismatch") ||
    lower.includes("version mismatch") ||
    lower.includes("incompatible daemon") ||
    lower.includes("protocol mismatch") ||
    /版本不匹配|核心程序版本过旧/.test(combined)
  ) {
    return {
      id: "daemon_version_mismatch",
      title: "本地核心服务版本与插件不一致",
      summary:
        "插件已更新，但后台核心程序仍停留在旧版本。请运行自检自动更新；如果网络受限，也可手动导入对应版本的离线核心程序包。",
      dataSafetyNote: DEFAULT_DATA_SAFETY_NOTE,
      rawDetail,
      retryable: true,
      actions: [
        { label: "自检并更新核心服务", kind: "run_health_scan", primary: true },
        { label: "导入离线核心包", kind: "import_offline_daemon" },
        { label: "重试", kind: "retry_action" },
      ],
    };
  }

  // 4. Daemon missing or blocked by antivirus/Defender
  if (
    lower.includes("no_native_daemon") ||
    lower.includes("daemon_missing") ||
    lower.includes("daemon_blocked") ||
    lower.includes("quarantine") ||
    lower.includes("paperforge-daemon") ||
    lower.includes("spawn enoent") ||
    lower.includes("access is denied") ||
    lower.includes("defender") ||
    /杀毒|隔离|核心程序缺失|无法启动核心/.test(combined)
  ) {
    return {
      id: "daemon_missing_or_blocked",
      title: "本地核心服务缺失或被安全软件拦截",
      summary:
        "未能启动 paperforge-daemon，常见原因是下载失败或被 Windows Defender / 安全软件误报隔离。你可以将该目录加入信任列表后重试，或直接导入官方离线核心程序包。",
      dataSafetyNote: DEFAULT_DATA_SAFETY_NOTE,
      rawDetail,
      retryable: true,
      actions: [
        {
          label: "导入离线核心包",
          kind: "import_offline_daemon",
          primary: true,
        },
        { label: "运行环境自检", kind: "run_health_scan" },
        { label: "提交反馈", kind: "open_feedback_modal" },
      ],
    };
  }

  // 5. WebVPN / institutional session expired
  if (
    lower.includes("webvpn_expired") ||
    (lower.includes("webvpn") &&
      (lower.includes("expir") ||
        lower.includes("login") ||
        lower.includes("401") ||
        lower.includes("302") ||
        lower.includes("unauth") ||
        lower.includes("session") ||
        /过期|失效|重新登录/.test(combined))) ||
    lower.includes("session_expired") ||
    lower.includes("wengine_vpn_ticket")
  ) {
    return {
      id: "webvpn_expired",
      title: "校园网 WebVPN 登录态已过期",
      summary:
        "当前保存的学校统一身份认证会话已失效，无法代你通过校园网获取全文。请重新登录验证一次，之后即可恢复抓取。",
      dataSafetyNote: DEFAULT_DATA_SAFETY_NOTE,
      rawDetail,
      retryable: true,
      actions: [
        { label: "重新验证 WebVPN", kind: "run_webvpn_verify", primary: true },
        {
          label: "打开获取设置",
          kind: "open_settings_tab",
          targetTab: "fetch",
        },
      ],
    };
  }

  // 6. Publisher anti-bot / captcha challenge
  if (
    lower.includes("publisher_antibot") ||
    lower.includes("antibot") ||
    lower.includes("anti-bot") ||
    lower.includes("captcha") ||
    lower.includes("cloudflare") ||
    lower.includes("turnstile") ||
    lower.includes("challenge") ||
    lower.includes("risk_control") ||
    /人机验证|风控|拦截/.test(combined)
  ) {
    return {
      id: "publisher_antibot",
      title: "出版商触发了反爬风控验证",
      summary:
        "这是目标出版商网站的正常人机验证限制，并非插件故障。你可以在浏览器中完成一次验证后重试，或改用开放获取来源 / 手动下载 PDF 放入 Zotero。",
      dataSafetyNote: DEFAULT_DATA_SAFETY_NOTE,
      rawDetail,
      retryable: true,
      actions: [
        { label: "查看处理说明", kind: "open_quick_guide", primary: true },
        { label: "稍后重试", kind: "retry_action" },
        { label: "反馈该站点", kind: "open_feedback_modal" },
      ],
    };
  }

  // 7. No institutional entitlement / paywall
  if (
    lower.includes("fetch_no_entitlement") ||
    lower.includes("no_entitlement") ||
    lower.includes("no entitlement") ||
    lower.includes("paywall") ||
    lower.includes("subscription required") ||
    lower.includes("402") ||
    lower.includes("purchase required") ||
    /无权限|无全文权限|未订阅|需要购买/.test(combined)
  ) {
    return {
      id: "fetch_no_entitlement",
      title: "当前账号或校园网无该文献全文权限",
      summary:
        "这不是插件故障，而是当前机构订阅范围未覆盖此期刊/论文，或尚未开放全文。你可以尝试通过校园网重新登录、寻找作者开放获取版本，或手动导入 PDF。",
      dataSafetyNote: DEFAULT_DATA_SAFETY_NOTE,
      rawDetail,
      retryable: false,
      actions: [
        { label: "查看获取说明", kind: "open_quick_guide", primary: true },
        { label: "提交反馈", kind: "open_feedback_modal" },
      ],
    };
  }

  // 8. OCR Token missing
  if (
    lower.includes("ocr_token_missing") ||
    (isOcrContext &&
      (lower.includes("api key not configured") ||
        lower.includes("api_key_not_configured") ||
        lower.includes("missing api key") ||
        lower.includes("no api key") ||
        lower.includes("missing token") ||
        lower.includes("token_missing") ||
        lower.includes("not configured") ||
        /未配置|缺少.*(key|token)/i.test(combined)))
  ) {
    return {
      id: "ocr_token_missing",
      title: "尚未配置云端 OCR Token",
      summary:
        "本地免费引擎 native_pdf 无需任何 Token 即可直接提取文字层；如需使用云端版面解析引擎 PaddleOCR（含免费每日额度）或 MinerU，请先填入对应 Token。",
      dataSafetyNote: DEFAULT_DATA_SAFETY_NOTE,
      rawDetail,
      retryable: false,
      actions: [
        { label: "快速填写 OCR Token", kind: "open_quick_key", primary: true },
        {
          label: "打开 OCR 设置",
          kind: "open_settings_tab",
          targetTab: "ocr",
        },
        { label: "查看配置说明", kind: "open_quick_guide" },
      ],
    };
  }

  // 9. OCR Token invalid / unauthorized
  if (
    lower.includes("ocr_token_invalid") ||
    (isOcrContext &&
      (lower.includes("401") ||
        lower.includes("403") ||
        lower.includes("unauthorized") ||
        lower.includes("invalid_api_key") ||
        lower.includes("invalid token") ||
        lower.includes("authentication") ||
        /token.*无效|鉴权失败|密钥错误/i.test(combined)))
  ) {
    return {
      id: "ocr_token_invalid",
      title: "云端 OCR Token 无效或已失效",
      summary:
        "请检查粘贴的 PaddleOCR（含免费每日额度）或 MinerU Token 是否完整、未包含多余空格或过期。你也可以暂时切换回本地免费引擎 native_pdf 继续阅读。",
      dataSafetyNote: DEFAULT_DATA_SAFETY_NOTE,
      rawDetail,
      retryable: false,
      actions: [
        { label: "重新填写 OCR Token", kind: "open_quick_key", primary: true },
        {
          label: "打开 OCR 设置",
          kind: "open_settings_tab",
          targetTab: "ocr",
        },
      ],
    };
  }

  // 10. OCR quota exhausted
  if (
    lower.includes("ocr_quota_exhausted") ||
    (isOcrContext &&
      (lower.includes("429") ||
        lower.includes("quota") ||
        lower.includes("rate limit") ||
        lower.includes("insufficient") ||
        lower.includes("balance") ||
        /额度.*用尽|配额|超限/.test(combined)))
  ) {
    return {
      id: "ocr_quota_exhausted",
      title: "云端 OCR 额度已用尽",
      summary:
        "当前 PaddleOCR（免费每日额度）或 MinerU 账户额度不足或触发频次限制。请等待额度重置、切换其他云端 Token，或临时使用本地免费引擎 native_pdf。",
      dataSafetyNote: DEFAULT_DATA_SAFETY_NOTE,
      rawDetail,
      retryable: true,
      actions: [
        { label: "更换 OCR Token", kind: "open_quick_key", primary: true },
        {
          label: "打开 OCR 设置",
          kind: "open_settings_tab",
          targetTab: "ocr",
        },
        { label: "稍后重试", kind: "retry_action" },
      ],
    };
  }

  // 11. Network timeout or proxy failure
  if (
    lower.includes("etimedout") ||
    lower.includes("timed out") ||
    lower.includes("timeout") ||
    lower.includes("econnrefused") ||
    lower.includes("econnreset") ||
    lower.includes("enotfound") ||
    lower.includes("os error 10060") ||
    lower.includes("os error 10054") ||
    lower.includes("os error 10061") ||
    lower.includes("proxy") ||
    lower.includes("socks5") ||
    lower.includes("failed to fetch") ||
    lower.includes("network") ||
    lower.includes("tls") ||
    lower.includes("ssl") ||
    /超时|代理|网络/.test(combined)
  ) {
    return {
      id: "network_timeout_or_proxy",
      title: "网络连接超时或代理设置异常",
      summary:
        "请求未能按时完成，可能是当前网络波动、代理地址未启动或目标服务响应较慢。请检查网络/代理设置后重试。",
      dataSafetyNote: DEFAULT_DATA_SAFETY_NOTE,
      rawDetail,
      retryable: true,
      actions: [
        { label: "重试", kind: "retry_action", primary: true },
        {
          label: "检查网络设置",
          kind: "open_settings_tab",
          targetTab: "general",
        },
        { label: "复制诊断信息", kind: "copy_diagnostics" },
      ],
    };
  }

  // 12. Unknown fallback
  return {
    id: "unknown",
    title: "操作未能完成",
    summary:
      formatHumanError(err) ||
      "发生了一个未预期的错误，你可以先重试或导出脱敏诊断包协助排查。",
    dataSafetyNote: DEFAULT_DATA_SAFETY_NOTE,
    rawDetail,
    retryable: true,
    actions: [
      { label: "重试", kind: "retry_action", primary: true },
      { label: "复制诊断信息", kind: "copy_diagnostics" },
      { label: "提交反馈", kind: "open_feedback_modal" },
    ],
  };
}
