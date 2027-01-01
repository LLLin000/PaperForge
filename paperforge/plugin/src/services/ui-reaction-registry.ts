/**
 * Declarative UI Reaction Registry — pure mapping from
 * `(code, stage, hasInlineSlot)` -> UI feedback contract.
 *
 * Guarantees by construction:
 * 1. `stage === "save"` NEVER emits `test-connection` / connectivity prefixes.
 * 2. When `hasInlineSlot === true`, `showToast === false` (zero double-toasts).
 * 3. Actionable daemon codes (`config.migration_required`, `NO_PYTHON`, etc.)
 *    surface consistent localized messages and deterministic suggested actions.
 */

import { getActiveLang, t } from "../i18n";
import { formatHumanError } from "./feedback";

export type UiReactionStage = "save" | "test" | "switch" | "sync" | "general";

export type UiReactionSeverity = "error" | "warning" | "info";

export interface UiSuggestedAction {
  id: string;
  labelKey: string;
}

export interface UiReactionInput {
  code?: string | null;
  stage: UiReactionStage;
  hasInlineSlot: boolean;
  /** Optional raw error text / reason for fallback humanization. */
  rawMessage?: unknown;
}

export interface UiReactionOutput {
  severity: UiReactionSeverity;
  humanMessage: string;
  showToast: boolean;
  inlineMessage: string;
  suggestedAction?: UiSuggestedAction;
}

function normalizeCode(code: string | null | undefined): string {
  return String(code ?? "")
    .trim()
    .toLowerCase();
}

function canonicalCredentialSubcode(code: string): string | null {
  const m = /^(auth|keyring|credential|secret)[._](.+)$/.exec(code);
  if (!m) return null;
  return m[2].replace(/\./g, "_");
}

function humanizeCredentialCode(subcode: string): string | null {
  const zh = getActiveLang() === "zh";
  switch (subcode) {
    case "backend_locked":
    case "locked":
      return zh
        ? "系统钥匙串当前已锁定，请解锁后重试。"
        : "System keyring is locked. Unlock it and retry.";
    case "permission_denied":
      return zh
        ? "系统拒绝访问钥匙串，请在系统权限设置中允许访问后重试。"
        : "Permission denied accessing the system keyring.";
    case "backend_unavailable":
      return zh
        ? "当前环境无可用的系统密钥库服务。"
        : "System keyring backend is unavailable in this environment.";
    case "conflict":
      return zh
        ? "密钥槽位已存在值，请确认替换后重试。"
        : "A credential already exists for this slot.";
    case "input_required":
      return zh ? "请输入有效的 API Key。" : "Please enter a valid API key.";
    case "missing":
      return zh
        ? "尚未配置该服务的 API Key。"
        : "API key is not configured for this service.";
    case "confirm_required":
      return zh
        ? "删除密钥前需要二次确认。"
        : "Confirmation is required before deleting this credential.";
    case "invalid_profile":
      return zh ? "无效的密钥配置名称。" : "Invalid credential profile name.";
    case "backend_error":
      return zh
        ? "系统钥匙串读写异常，请重试。"
        : "System keyring returned an error. Please retry.";
    default:
      return null;
  }
}

function stripTestPrefix(msg: string): string {
  return msg
    .replace(
      /^ocr\s*(连通性?测试失败|connection\s*test\s*failed)\s*[:：]\s*/i,
      ""
    )
    .replace(/^(连通性?测试失败|connection\s*test\s*failed)\s*[:：]\s*/i, "")
    .trim();
}

/**
 * Pure declarative resolver turning a structured error/status code, operation
 * stage, and inline-slot presence into a single authoritative UI reaction.
 */
export function resolveUiReaction(input: UiReactionInput): UiReactionOutput {
  const code = normalizeCode(input.code);
  const { stage, hasInlineSlot, rawMessage } = input;
  const credentialSubcode = canonicalCredentialSubcode(code);

  let severity: UiReactionSeverity = "error";
  let humanMessage = "";
  let suggestedAction: UiSuggestedAction | undefined;

  if (code === "config.migration_required" || code === "migration_required") {
    severity = "warning";
    humanMessage = t("err_human_config_migration_required");
    suggestedAction = {
      id: "config.migrate",
      labelKey: "config_migration_banner_btn",
    };
  } else if (
    code === "no_python" ||
    code === "python_optional" ||
    code === "runtime_optional"
  ) {
    severity = "info";
    humanMessage = t("err_human_no_python");
    suggestedAction = {
      id: "runtime.install_optional",
      labelKey: "setup_btn_install_engine",
    };
  } else if (credentialSubcode !== null) {
    severity = "error";
    const rawTrimmed = typeof rawMessage === "string" ? rawMessage.trim() : "";
    const rawMatchesCode = !rawTrimmed || normalizeCode(rawTrimmed) === code;
    const mapped = humanizeCredentialCode(credentialSubcode);
    const reason = rawMatchesCode
      ? (mapped ?? stripTestPrefix(formatHumanError(code)))
      : stripTestPrefix(formatHumanError(rawTrimmed));
    humanMessage =
      stage === "save"
        ? t("err_secret_save_failed").replace("{reason}", reason)
        : reason;
    if (
      credentialSubcode === "missing" ||
      credentialSubcode === "input_required"
    ) {
      suggestedAction = {
        id: "credential.focus_input",
        labelKey: "credential_action_focus_input",
      };
    } else if (credentialSubcode === "backend_unavailable") {
      suggestedAction = {
        id: "credential.copy_libsecret_cmd",
        labelKey: "credential_action_copy_libsecret_cmd",
      };
    }
  } else if (code === "vault_upgrade_barrier_active") {
    severity = "warning";
    humanMessage = t("err_human_upgrade_barrier");
  } else if (code === "zotero_db_unreadable" || code === "sqlite_busy") {
    severity = "warning";
    humanMessage = t("err_human_zotero_locked");
  } else if (stage === "save") {
    severity = "error";
    const rawStr = typeof rawMessage === "string" ? rawMessage : "";
    const reason = stripTestPrefix(
      formatHumanError(rawMessage ?? (code || "save failed"))
    );
    const isSecretSave = /keyring|keychain|credential|密钥|api\s*key/i.test(
      `${code} ${rawStr}`
    );
    const tpl = isSecretSave
      ? t("err_secret_save_failed")
      : t("err_config_save_failed");
    humanMessage = tpl.replace("{reason}", reason);
  } else {
    severity = "error";
    humanMessage = formatHumanError(rawMessage ?? code);
  }

  // Hard invariant: save stage must NEVER carry test-connection prefixes.
  if (stage === "save") {
    humanMessage = stripTestPrefix(humanMessage);
  }

  // Hard invariant: inline slot owns the message; never double-toast.
  const showToast = !hasInlineSlot;

  return {
    severity,
    humanMessage,
    showToast,
    inlineMessage: hasInlineSlot ? humanMessage : "",
    ...(suggestedAction ? { suggestedAction } : {}),
  };
}
