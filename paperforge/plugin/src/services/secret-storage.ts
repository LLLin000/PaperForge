/**
 * Environment hygiene for credential-free subprocesses (#173 / C1).
 *
 * C1 removed SecretStorage runtime authority: the plugin no longer reads,
 * stores, or injects credentials.  Legacy env names (PAPERFORGE_CREDENTIAL_/
 * PADDLEOCR_/VECTOR_DB_/OPENAI_) are redacted from the environment the
 * plugin passes to child processes — Python resolves credentials itself from
 * the canonical env or the OS keyring (paperforge/credentials.py).
 *
 * The ONLY remaining SecretStorage touch is the explicit, user-mediated
 * MIGRATION bridge below (#138 §6): a one-time read → `auth set --stdin` →
 * verified → old value cleared.  Normal runtime never consults it.
 */

import { t } from "../i18n";
import { formatHumanError } from "./feedback";

// ── Env redaction ──

const LEGACY_CREDENTIAL_ENV_PREFIXES = [
  "PAPERFORGE_CREDENTIAL_",
  "PADDLEOCR_",
  "VECTOR_DB_",
  "OPENAI_",
  "EASYSCHOLAR_",
  "ZOTERO_API_",
  "ANTHROPIC_",
  "MISTRAL_",
  "MINERU_",
  "DEEPSEEK_",
  "SILICONFLOW_",
  "TRANS_API_",
];

const PAPERFORGE_SECRET_ENV_RE = /^PAPERFORGE_.*_(?:API_KEY|SECRET|TOKEN)$/i;

export function stripCredentialEnv(
  env: Record<string, string | undefined>
): Record<string, string | undefined> {
  const result: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (
      LEGACY_CREDENTIAL_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)) ||
      PAPERFORGE_SECRET_ENV_RE.test(key)
    ) {
      continue;
    }
    result[key] = value;
  }
  return result;
}

// ── Command classification ──

const ALLOWLISTED_COMMANDS = new Set(["ocr", "memory", "embed"]);

export function isAllowlistedCommand(commandType: string): boolean {
  return ALLOWLISTED_COMMANDS.has(commandType);
}

// ── SecretStorage → keyring migration bridge (explicit, user-mediated) ───

export interface SecretAccess {
  getSecret(id: string): Promise<string | null>;
  setSecret(id: string, secret: string): Promise<void>;
}

export interface MigrationDeps {
  /** Backend credential-write capability — injected by the caller as
   * `client.authSetSecret(kind, value, {replace: false})`.  This module
   * owns ONLY the host side of the migration bridge (where the legacy
   * SecretStorage value lives, how to clear it); it never assembles
   * backend argv. */
  writeCredential: (
    kind: "ocr" | "embedding",
    value: string
  ) => Promise<boolean>;
  /** Optional `auth status` readback verifier invoked after writeCredential
   * succeeds and BEFORE clearing the legacy SecretStorage value. When
   * provided and it returns false or throws, the legacy value is preserved. */
  verifyCredential?: (kind: "ocr" | "embedding") => Promise<boolean>;
}

export interface LegacyMigrationResult {
  migrated: string[];
  warnings: string[];
}

/** Known legacy SecretStorage ids (dash format per Obsidian API). */
const LEGACY_OCR_SECRET_ID = "paddleocr-api-key";
const LEGACY_EMBEDDING_GLOBAL_ID = "vector-db-api-key";

/**
 * Legacy profile-scoped embedding id formula — MIGRATION KNOWLEDGE ONLY.
 * The deleted runtime used `vector-db-api-key-v2-<sha256(baseUrl\0model)>`
 * for embedding secrets; real old users hold their key under that id, not
 * the fixed global one.  This must never become a runtime credential
 * identity again.
 */
export async function legacyEmbeddingSecretIds(
  baseUrl: string,
  model: string
): Promise<string[]> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      `${baseUrl.trim()}\u0000${model.trim() || "text-embedding-3-small"}`
    )
  );
  const digestHex = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return [
    `vector-db-api-key-v2-${digestHex.slice(0, 40)}`,
    LEGACY_EMBEDDING_GLOBAL_ID,
  ];
}

/**
 * #173 corrective: one-time migration of a legacy Obsidian SecretStorage
 * value into the Python credential authority.  Explicit user action only —
 * runtime never reads SecretStorage.  Reads once → `auth set --stdin` →
 * verified via `auth status` (when `verifyCredential` supplied) → old value
 * cleared (empty set is the Obsidian deletion primitive; when unsupported
 * the warning carries manual steps). Checks all legacy candidate IDs so
 * duplicate stale entries are cleared safely or reported explicitly.
 */
export async function migrateLegacySecret(
  kind: "ocr" | "embedding",
  ss: SecretAccess | undefined,
  deps: MigrationDeps,
  embeddingProfile?: { baseUrl: string; model: string }
): Promise<LegacyMigrationResult> {
  if (!ss || typeof ss.getSecret !== "function") {
    return { migrated: [], warnings: ["SecretStorage unavailable"] };
  }
  // #173 corrective: real old embedding secrets live under the
  // profile-hashed v2 id — check it (plus the fixed global fallback)
  // before reporting "no legacy credentials".
  const ids =
    kind === "embedding"
      ? await legacyEmbeddingSecretIds(
          embeddingProfile?.baseUrl ?? "",
          embeddingProfile?.model ?? ""
        )
      : [LEGACY_OCR_SECRET_ID];

  const migrated: string[] = [];
  const warnings: string[] = [];
  let migratedValue: string | null = null;

  for (const id of ids) {
    const value = await ss.getSecret(id);
    if (!value) continue;

    // A primary legacy ID already migrated and verified in this pass:
    // - If a secondary ID holds the exact same secret, clear it cleanly.
    // - If a secondary ID holds a different value, preserve it and warn
    //   instead of silently overwriting or discarding user credentials.
    if (migratedValue !== null) {
      if (value === migratedValue) {
        try {
          await ss.setSecret(id, "");
          migrated.push(id);
        } catch {
          migrated.push(id);
          warnings.push(t("migrate_secret_clear_warn"));
        }
      } else {
        warnings.push(t("migrate_secret_already_exists"));
      }
      continue;
    }

    // The capability's contract is true-or-throw (PaperForgeClient
    // semantics); the migration workflow normalizes a rejection into a
    // host-level result — never lets it escape (e.g. the canonical keyring
    // already holds a value and replace:false was declined).
    let ok = false;
    let writeErr: unknown = null;
    try {
      ok = await deps.writeCredential(kind, value);
    } catch (err: unknown) {
      ok = false;
      writeErr = err;
    }
    if (!ok) {
      const errLower = String(
        writeErr instanceof Error ? writeErr.message : (writeErr ?? "")
      ).toLowerCase();
      if (
        errLower.includes("already exists") ||
        errLower.includes("credential.conflict") ||
        errLower.includes("credential_conflict") ||
        errLower.includes("conflict")
      ) {
        warnings.push(t("migrate_secret_already_exists"));
        return { migrated, warnings };
      }
      if (
        errLower.includes("no_python") ||
        errLower.includes("runtime not installed") ||
        errLower.includes("daemon shut down")
      ) {
        warnings.push(t("migrate_secret_engine_not_ready"));
        return { migrated, warnings };
      }
      const detail = writeErr
        ? formatHumanError(writeErr)
        : t("err_human_generic");
      warnings.push(
        t("migrate_secret_write_failed").replace("{detail}", detail)
      );
      return { migrated, warnings };
    }

    // Readback verification before deleting the legacy SecretStorage value.
    if (typeof deps.verifyCredential === "function") {
      let verified = false;
      let verifyErr: unknown = null;
      try {
        verified = await deps.verifyCredential(kind);
      } catch (err: unknown) {
        verified = false;
        verifyErr = err;
      }
      if (!verified) {
        const detail = verifyErr
          ? formatHumanError(verifyErr)
          : "auth status readback did not confirm credential";
        warnings.push(
          t("migrate_secret_write_failed").replace("{detail}", detail)
        );
        return { migrated, warnings };
      }
    }

    migratedValue = value;
    try {
      await ss.setSecret(id, "");
      migrated.push(id);
    } catch {
      migrated.push(id);
      warnings.push(t("migrate_secret_clear_warn"));
    }
  }
  return { migrated, warnings };
}
