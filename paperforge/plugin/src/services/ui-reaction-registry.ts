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

import { t } from "../i18n";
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
  } else if (
    code.startsWith("auth.") ||
    code.startsWith("keyring.") ||
    code.startsWith("credential.") ||
    code.startsWith("secret.")
  ) {
    severity = "error";
    const reason =
      typeof rawMessage === "string" && rawMessage.trim()
        ? stripTestPrefix(formatHumanError(rawMessage))
        : stripTestPrefix(formatHumanError(code));
    humanMessage = t("err_secret_save_failed").replace("{reason}", reason);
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
