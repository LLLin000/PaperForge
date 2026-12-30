import { describe, expect, it, vi } from "vitest";
import type {
  VaultHealthApplyDto,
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
    getLastError: () => null,
    scanHealth: vi.fn().mockResolvedValue(report),
    applyHealth: vi.fn().mockResolvedValue({
      dry_run: false,
      applied: [{ check_id: "workspace.nested_same_name_dir" }],
      skipped: [],
      failed: [],
      trash_batch_ids: ["batch-1"],
      audit_event_ids: ["hev-1"],
      rescan_summary: { total: 0, actionable: 0 },
      ok: true,
    }),
    dismissFinding: vi.fn().mockResolvedValue(true),
    getHistory: vi.fn().mockResolvedValue([]),
    restoreTrashBatch: vi.fn().mockResolvedValue({ ok: true }),
    notify: vi.fn(),
    onAfterApply: vi.fn(),
    onOpenConflicts: vi.fn(),
    onOpenUpgrade: vi.fn(),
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
      /layout_version|domain_mode|TrashBatch|SHA-256|Tier\s*\d|一键/i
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
    expect(root.textContent).toContain("已保护，不会自动修改");
    expect(
      root.querySelector('[data-pf-testid^="vault-health-archive-"]')
    ).toBeNull();
  });

  it("surfaces honest error banner when daemon returns UNKNOWN_OP", async () => {
    const root = document.createElement("div");
    const host = mkHost([], {
      getCachedHealth: () => null,
      getLastError: () => ({
        code: "UNKNOWN_OP",
        message: "Unknown op: health.scan",
      }),
      scanHealth: vi.fn().mockResolvedValue(null),
    });
    const panel = renderVaultHealthPanel(root, host);
    await panel.refresh("deep");

    const errBanner = root.querySelector(
      '[data-pf-testid="vault-health-error"]'
    );
    expect(errBanner).not.toBeNull();
    expect(errBanner!.textContent).toContain("后台服务版本较旧");
    expect(
      root.querySelector('[data-pf-testid="vault-health-retry"]')
    ).not.toBeNull();
  });

  it("allows deep scan click to preempt an in-flight fast scan", async () => {
    let resolveFast!: (v: VaultHealthScanDto | null) => void;
    const fastPromise = new Promise<VaultHealthScanDto | null>((r) => {
      resolveFast = r;
    });
    const deepReport = mkScan([mkFinding({ finding_id: "hf_deep" })]);
    const scanHealth = vi.fn().mockImplementation((mode: "fast" | "deep") => {
      return mode === "fast" ? fastPromise : Promise.resolve(deepReport);
    });
    const root = document.createElement("div");
    const host = mkHost([], { getCachedHealth: () => null, scanHealth });
    const panel = renderVaultHealthPanel(root, host);

    const fastTask = panel.refresh("fast");
    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="vault-health-deep-scan"]'
      )!
      .click();
    await new Promise((r) => setTimeout(r, 0));

    expect(scanHealth).toHaveBeenCalledWith("fast");
    expect(scanHealth).toHaveBeenCalledWith("deep");
    expect(root.textContent).toContain("发现历史嵌套重复目录");

    // Resolving the stale fast scan afterwards must not wipe deep results.
    resolveFast(mkScan([]));
    await fastTask;
    expect(root.textContent).toContain("发现历史嵌套重复目录");
  });

  it("renders open_resolver actions for legacy engine dir and OCR upgrades", () => {
    const root = document.createElement("div");
    const onOpenUpgrade = vi.fn();
    const onOpenConflicts = vi.fn();
    const host = mkHost(
      [
        mkFinding({
          finding_id: "hf_leg",
          check_id: "layout.legacy_engine_dir",
          tier: 2,
          action_kind: "open_resolver",
          title_zh: "发现旧版系统目录残留",
        }),
        mkFinding({
          finding_id: "hf_ocr",
          check_id: "ocr.bundle_upgrade_available",
          tier: 1,
          action_kind: "open_resolver",
          title_zh: "部分已解析文献可升级结构",
        }),
      ],
      { onOpenUpgrade, onOpenConflicts }
    );
    renderVaultHealthPanel(root, host);

    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="vault-health-open-layout.legacy_engine_dir"]'
      )!
      .click();
    expect(onOpenUpgrade).toHaveBeenCalledTimes(1);

    root
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="vault-health-open-ocr.bundle_upgrade_available"]'
      )!
      .click();
    expect(onOpenConflicts).toHaveBeenCalledTimes(1);
  });

  it("provides direct restore button on maintenance history rows with trash_batch_id", async () => {
    const root = document.createElement("div");
    const restoreTrashBatch = vi.fn().mockResolvedValue({ ok: true });
    const host = mkHost([], {
      restoreTrashBatch,
      getHistory: vi.fn().mockResolvedValue([
        {
          event_id: "hev-1",
          timestamp: "2026-12-30T15:00:00Z",
          action: "apply",
          check_id: "workspace.nested_same_name_dir",
          finding_id: "hf_test_1",
          tier: 2,
          affected_count: 10,
          status: "ok",
          summary: "Archived 10 nested item(s) to Trash",
          trash_batch_id: "batch-xyz",
          rollback_kind: "trash_restore",
        },
      ]),
    });
    renderVaultHealthPanel(root, host);

    const hist = root.querySelector<HTMLDetailsElement>(
      '[data-pf-testid="vault-health-history"]'
    )!;
    hist.open = true;
    hist.dispatchEvent(new Event("toggle"));
    await new Promise((r) => setTimeout(r, 0));

    const undoBtn = root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="vault-health-undo-hev-1"]'
    );
    expect(undoBtn).not.toBeNull();
    expect(undoBtn!.textContent).toContain("放回原处");
    undoBtn!.click();
    await new Promise((r) => setTimeout(r, 0));

    expect(restoreTrashBatch).toHaveBeenCalledWith("batch-xyz");
  });

  it("shows immediate busy feedback on clicked fix button and removes finding optimistically without deep rescan", async () => {
    let resolveApply!: (v: VaultHealthApplyDto | null) => void;
    const applyHealth = vi.fn().mockImplementation(
      () =>
        new Promise<VaultHealthApplyDto | null>((r) => {
          resolveApply = r;
        })
    );
    const scanHealth = vi.fn();
    const updateCachedHealth = vi.fn();
    const root = document.createElement("div");
    const host = mkHost(
      [
        mkFinding({
          finding_id: "hf_bloat",
          check_id: "index.db_bloat",
          tier: 1,
          action_kind: "one_click",
          title_zh: "检索数据库可整理释放空间",
        }),
      ],
      { applyHealth, scanHealth, updateCachedHealth }
    );
    renderVaultHealthPanel(root, host);

    const fixBtn = root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="vault-health-fix-index.db_bloat"]'
    )!;
    fixBtn.click();

    const busyBtn = root.querySelector<HTMLButtonElement>(
      '[data-pf-testid="vault-health-fix-index.db_bloat"]'
    )!;
    expect(busyBtn.disabled).toBe(true);
    expect(busyBtn.textContent).toContain("优化中…");

    resolveApply({
      ok: true,
      dry_run: false,
      applied: [{ check_id: "index.db_bloat" }],
      skipped: [],
      failed: [],
      trash_batch_ids: [],
      audit_event_ids: ["hev-2"],
      rescan_summary: { total: 0, actionable: 0 },
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(
      root.querySelector('[data-pf-testid="vault-health-card-index.db_bloat"]')
    ).toBeNull();
    expect(updateCachedHealth).toHaveBeenCalled();
    expect(scanHealth).not.toHaveBeenCalled();
  });
});
