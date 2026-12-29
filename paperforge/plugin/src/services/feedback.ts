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
