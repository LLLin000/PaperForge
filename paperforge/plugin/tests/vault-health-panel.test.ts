import { describe, expect, it, vi } from "vitest";
import type {
  VaultHealthFindingDto,
  VaultHealthScanDto,
} from "../src/client/paperforge-client";
import {
  renderVaultHealthBar,
  renderVaultHealthPanel,
  type VaultHealthHost,
} from "../src/views/vault-health-panel";

function mkFinding(
  overrides: Partial<VaultHealthFindingDto>
): VaultHealthFindingDto {
  return {
    finding_id: "hf_test_1",
    check_id: "workspace.nested_same_name_dir",
    category: "workspace",
    tier: 2,
    title_zh: "发现历史嵌套重复目录",
    title_en: "Nested duplicate literature folder detected",
    summary_zh: "已核对 972 项历史嵌套内容：0 篇缺失、0 篇独有正文。",
    summary_en: "Verified 972 nested entries: 0 missing, 0 unique notes.",
    affected_count: 972,
    reclaimable_bytes: 120 * 1024 * 1024,
    safety_evidence: { verified_deep: true, unique_content_count: 0 },
    samples: ["Resources/Literature/Literature"],
    action_kind: "archive_to_trash",
    reversible: true,
    barrier_required: false,
    dismissed: false,
    ...overrides,
  };
}

function mkScan(findings: VaultHealthFindingDto[]): VaultHealthScanDto {
  return {
    scan_id: "hscan-1",
    mode: "deep",
    scanned_at: "2026-12-30T14:50:00Z",
    elapsed_ms: 42,
    counts: {
      tier0: findings.filter((f) => f.tier === 0).length,
      tier1: findings.filter((f) => f.tier === 1).length,
      tier2: findings.filter((f) => f.tier === 2).length,
      tier3: findings.filter((f) => f.tier === 3).length,
      total: findings.length,
      actionable: findings.filter((f) => f.tier >= 1 && !f.dismissed).length,
    },
    findings,
    blocked_reason: null,
    vault_state_seq: 1,
  };
}

function mkHost(
  findings: VaultHealthFindingDto[],
  overrides: Partial<VaultHealthHost> = {}
): VaultHealthHost {
  const report = mkScan(findings);
  return {
    isZh: true,
    getCachedHealth: () => report,
    scanHealth: vi.fn().mockResolvedValue(report),
    applyHealth: vi.fn().mockResolvedValue({
      dry_run: false,
      applied: [],
      skipped: [],
      failed: [],
      trash_batch_ids: ["batch-1"],
      audit_event_ids: ["hev-1"],
      rescan_summary: { total: 0, actionable: 0 },
      ok: true,
    }),
    dismissFinding: vi.fn().mockResolvedValue(true),
    getHistory: vi.fn().mockResolvedValue([]),
    notify: vi.fn(),
    onAfterApply: vi.fn(),
    ...overrides,
  };
}

describe("vault-health-panel (FS-2026-008C)", () => {
  it("hides top bar when only Tier 0 or dismissed findings exist", () => {
    const root = document.createElement("div");
    expect(
      renderVaultHealthBar(root, mkHost([mkFinding({ tier: 0 })]), vi.fn())
    ).toBeNull();
    expect(
      renderVaultHealthBar(
        root,
        mkHost([mkFinding({ dismissed: true })]),
        vi.fn()
      )
    ).toBeNull();
  });

  it("renders non-blocking top bar with review and dismiss actions", async () => {
    const root = document.createElement("div");
    const onOpen = vi.fn();
    const host = mkHost([mkFinding({})]);
    const bar = renderVaultHealthBar(root, host, onOpen);
    expect(bar).not.toBeNull();
    expect(bar!.textContent).toContain("发现历史嵌套重复目录");
    expect(bar!.textContent).not.toMatch(
      /layout_version|domain_mode|TrashBatch|Tier\s*\d/i
    );

    bar!
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="vault-health-bar-review"]'
      )!
      .click();
    expect(onOpen).toHaveBeenCalledTimes(1);

    bar!
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="vault-health-bar-dismiss"]'
      )!
      .click();
    await Promise.resolve();
    expect(host.dismissFinding).toHaveBeenCalledWith(
      "hf_test_1",
      "until_changed"
    );
  });

  it("requires inline confirmation before sending confirmTier2: true", async () => {
    const root = document.createElement("div");
    const host = mkHost([mkFinding({})]);
    renderVaultHealthPanel(root, host);

    expect(root.textContent).not.toMatch(
      /layout_version|domain_mode|TrashBatch|SHA-256|Tier\s*\d/i
    );
    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="vault-health-archive-workspace.nested_same_name_dir"]'
      )!
      .click();
    expect(host.applyHealth).not.toHaveBeenCalled();

    const confirmBtn = root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="vault-health-confirm-ok-workspace.nested_same_name_dir"]'
    );
    expect(confirmBtn).not.toBeNull();
    confirmBtn!.click();
    await new Promise((r) => setTimeout(r, 0));

    expect(host.applyHealth).toHaveBeenCalledWith({
      findingIds: ["hf_test_1"],
      checkIds: ["workspace.nested_same_name_dir"],
      confirmTier2: true,
    });
  });

  it("protects Tier 3 findings with no archive button", () => {
    const root = document.createElement("div");
    const host = mkHost([
      mkFinding({
        finding_id: "hf_uniq",
        check_id: "workspace.coexisting_legacy_note",
        tier: 3,
        title_zh: "发现含独有内容的旧版笔记",
        action_kind: "manual_only",
      }),
    ]);
    renderVaultHealthPanel(root, host);
    expect(root.textContent).toContain("已保护，系统不会自动修改这些内容");
    expect(
      root.querySelector('[data-pf-testid^="vault-health-archive-"]')
    ).toBeNull();
  });
});
