import { describe, expect, it, vi } from "vitest";
import {
  resolveUiReaction,
  type UiReactionStage,
} from "../src/services/ui-reaction-registry";
import { PaperForgeClient } from "../src/client/paperforge-client";
import type { Transport } from "../src/client/transport";

describe("ui-reaction-registry", () => {
  const stages: UiReactionStage[] = [
    "save",
    "test",
    "switch",
    "sync",
    "general",
  ];

  it("never double-toasts when hasInlineSlot is true across all codes and stages", () => {
    const codes = [
      "config.migration_required",
      "NO_PYTHON",
      "auth.write_failed",
      "keyring.locked",
      "credential.backend_unavailable",
      "vault_upgrade_barrier_active",
      "zotero_db_unreadable",
      "UNKNOWN_ERR",
    ];
    for (const code of codes) {
      for (const stage of stages) {
        const inline = resolveUiReaction({
          code,
          stage,
          hasInlineSlot: true,
          rawMessage: "boom",
        });
        expect(inline.showToast).toBe(false);
        expect(inline.inlineMessage.length).toBeGreaterThan(0);

        const toast = resolveUiReaction({
          code,
          stage,
          hasInlineSlot: false,
          rawMessage: "boom",
        });
        expect(toast.showToast).toBe(true);
        expect(toast.inlineMessage).toBe("");
        expect(toast.humanMessage.length).toBeGreaterThan(0);
      }
    }
  });

  it("never emits test-connection prefixes when stage === 'save'", () => {
    const cases = [
      { code: "auth.write_failed", rawMessage: "OCR 连通测试失败：保存失败" },
      {
        code: "keyring.permission_denied",
        rawMessage: "OCR connection test failed: access denied",
      },
      {
        code: "SAVE_ERR",
        rawMessage: "连通性测试失败：写入钥匙串失败",
      },
    ];
    for (const c of cases) {
      const r = resolveUiReaction({
        code: c.code,
        stage: "save",
        hasInlineSlot: true,
        rawMessage: c.rawMessage,
      });
      expect(r.severity).toBe("error");
      expect(r.showToast).toBe(false);
      expect(r.humanMessage).not.toMatch(
        /连通性?测试失败|connection\s*test\s*failed/i
      );
    }
  });

  it("maps config.migration_required to config.migrate suggestedAction", () => {
    const r = resolveUiReaction({
      code: "config.migration_required",
      stage: "switch",
      hasInlineSlot: true,
    });
    expect(r.severity).toBe("warning");
    expect(r.showToast).toBe(false);
    expect(r.suggestedAction).toEqual({
      id: "config.migrate",
      labelKey: "config_migration_banner_btn",
    });
    expect(r.humanMessage).not.toContain("config.migration_required");
  });

  it("maps NO_PYTHON to optional guidance (info severity)", () => {
    const r = resolveUiReaction({
      code: "NO_PYTHON",
      stage: "general",
      hasInlineSlot: false,
    });
    expect(r.severity).toBe("info");
    expect(r.showToast).toBe(true);
    expect(r.suggestedAction?.id).toBe("runtime.install_optional");
  });

  it("wraps auth.* and keyring.* errors in err_secret_save_failed only when stage === 'save' and emits credential suggestedActions", () => {
    const r1 = resolveUiReaction({
      code: "auth.backend_error",
      stage: "general",
      hasInlineSlot: true,
      rawMessage: "win32 cred write failed",
    });
    expect(r1.severity).toBe("error");
    expect(r1.humanMessage).not.toMatch(/保存密钥失败|Failed to save API key/);

    const r2 = resolveUiReaction({
      code: "keyring.locked",
      stage: "save",
      hasInlineSlot: false,
      rawMessage: "keychain locked",
    });
    expect(r2.severity).toBe("error");
    expect(r2.showToast).toBe(true);
    expect(r2.humanMessage).toMatch(/保存密钥失败|Failed to save API key/);

    const rMissing = resolveUiReaction({
      code: "credential.missing",
      stage: "test",
      hasInlineSlot: true,
    });
    expect(rMissing.suggestedAction?.id).toBe("credential.focus_input");
    expect(rMissing.humanMessage).not.toMatch(
      /保存密钥失败|Failed to save API key/
    );

    const rInputReq = resolveUiReaction({
      code: "credential.input_required",
      stage: "save",
      hasInlineSlot: true,
    });
    expect(rInputReq.suggestedAction?.id).toBe("credential.focus_input");
    expect(rInputReq.humanMessage).toMatch(
      /保存密钥失败|Failed to save API key/
    );

    const rUnavailable = resolveUiReaction({
      code: "credential.backend_unavailable",
      stage: "general",
      hasInlineSlot: true,
    });
    expect(rUnavailable.suggestedAction?.id).toBe(
      "credential.copy_libsecret_cmd"
    );
  });

  it("PaperForgeClient.kernelState calls kernel.state RPC with vault and falls back to null on error", async () => {
    const rpc = vi.fn().mockResolvedValueOnce(
      JSON.stringify({
        ok: true,
        command: "kernel.state",
        data: {
          vault: "D:/Vault",
          config_state: {
            status: "migration_required",
            suggested_action: "config.migrate",
          },
          engine_capabilities: {
            daemon: { available: true, version: "2.0.43" },
            ocr_rs: { available: false, path: null },
            embed: { available: false },
            zotero: { available: true },
            ground: { available: true },
            python_optional: { available: false, required: false },
          },
          credentials: {},
          active_jobs: [],
          recommended_action: "config.migrate",
        },
      })
    );
    const transport: Transport = {
      exec: vi.fn(),
      rpc,
      getVaultPath: () => "D:/Vault",
    };
    const client = new PaperForgeClient({ transport, vaultPath: "D:/Vault" });

    const state = await client.kernelState();
    expect(rpc).toHaveBeenCalledWith(
      { op: "kernel.state", vault: "D:/Vault" },
      5000
    );
    expect(state?.recommended_action).toBe("config.migrate");
    expect(state?.config_state.status).toBe("migration_required");

    // Older daemon / RPC error -> graceful null
    rpc.mockRejectedValueOnce(new Error("unknown op"));
    expect(await client.kernelState()).toBeNull();

    // Missing rpc function -> graceful null
    const noRpcClient = new PaperForgeClient({
      transport: { exec: vi.fn() },
    });
    expect(await noRpcClient.kernelState()).toBeNull();
  });
});
