import { afterEach, describe, expect, it, vi } from "vitest";
import PaperForgePlugin from "../src/main";

function makePlugin(staleSequence: number[]) {
  let idx = 0;
  const submitSpy = vi.fn().mockResolvedValue({ accepted: true });
  const plugin = Object.create(PaperForgePlugin.prototype) as any;
  plugin._unloaded = false;
  plugin._autoSyncRunning = false;
  plugin._healing = false;
  plugin.isHealing = () => Boolean(plugin._healing);
  plugin._daemonJobs = new Map();
  plugin._bgAssetRefreshTimer = null;
  plugin._bgAssetRefreshInFlight = false;
  plugin._bgAssetRefreshLastStaleCount = null;
  plugin._bgAssetRefreshStallCount = 0;
  plugin._bgAssetRefreshStopped = false;
  plugin._bgAssetRefreshHasRun = false;
  plugin._pageCacheAuditAttempted = true;
  plugin._emitStateChanged = vi.fn();
  plugin._refreshSettingTabIfOpen = vi.fn();
  plugin._scheduleThrottledSettingsRefresh = vi.fn();
  plugin._sameVaultPath = () => true;
  plugin.app = { vault: { adapter: { basePath: "/tmp/vault" } } };
  plugin.getClient = () => ({
    vaultUpgradePlan: vi.fn().mockImplementation(async () => {
      const rem = staleSequence[Math.min(idx, staleSequence.length - 1)] ?? 0;
      idx += 1;
      return {
        provenance: { needs_upgrade: false },
        manifest_state: { heal_pending: false },
        summary: {
          ocr_atoms: {
            total: 12,
            current: Math.max(0, 12 - rem),
            backfill_from_result_json: rem,
          },
        },
      };
    }),
    daemonSubmitJob: submitSpy,
  });
  return { plugin, submitSpy };
}

describe("FC-03 continuous background asset maintenance scheduler", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("schedules progressive 5-paper batches until stale count reaches 0", async () => {
    vi.useFakeTimers();
    const { plugin, submitSpy } = makePlugin([12, 7, 2, 0]);

    // Batch 1 (12 stale -> immediate 0ms)
    await plugin.refreshUpgradePlan();
    await vi.advanceTimersByTimeAsync(0);
    expect(submitSpy).toHaveBeenCalledTimes(1);
    expect(plugin._bgAssetRefreshInFlight).toBe(true);

    // Batch 1 finishes -> 7 stale remain -> schedules batch 2 after 15s
    plugin._handleDaemonPushEvent({
      event: "task.updated",
      data: {
        job_id: "j1",
        kind: "upgrade.heal",
        status: "succeeded",
        vault: "/tmp/vault",
      },
    });
    await vi.advanceTimersByTimeAsync(15000);
    expect(submitSpy).toHaveBeenCalledTimes(2);

    // Batch 2 finishes -> 2 stale remain -> schedules batch 3 after 15s
    plugin._handleDaemonPushEvent({
      event: "task.updated",
      data: {
        job_id: "j2",
        kind: "upgrade.heal",
        status: "succeeded",
        vault: "/tmp/vault",
      },
    });
    await vi.advanceTimersByTimeAsync(15000);
    expect(submitSpy).toHaveBeenCalledTimes(3);

    // Batch 3 finishes -> 0 stale remain -> stops cleanly
    plugin._handleDaemonPushEvent({
      event: "task.updated",
      data: {
        job_id: "j3",
        kind: "upgrade.heal",
        status: "succeeded",
        vault: "/tmp/vault",
      },
    });
    await vi.advanceTimersByTimeAsync(30000);
    expect(submitSpy).toHaveBeenCalledTimes(3);
    expect(plugin._bgAssetRefreshStopped).toBe(true);
  });

  it("stops auto-scheduling when stale count stalls (all remaining backed off/circuit-open)", async () => {
    vi.useFakeTimers();
    const { plugin, submitSpy } = makePlugin([2, 2, 2, 2]);

    await plugin.refreshUpgradePlan();
    await vi.advanceTimersByTimeAsync(0);
    expect(submitSpy).toHaveBeenCalledTimes(1);

    // First stall (2 -> 2): allows one more retry
    plugin._handleDaemonPushEvent({
      event: "task.updated",
      data: { job_id: "j1", kind: "upgrade.heal", status: "succeeded" },
    });
    await vi.advanceTimersByTimeAsync(15000);
    expect(submitSpy).toHaveBeenCalledTimes(2);

    // Second consecutive stall (2 -> 2): stops scheduling
    plugin._handleDaemonPushEvent({
      event: "task.updated",
      data: { job_id: "j2", kind: "upgrade.heal", status: "succeeded" },
    });
    await vi.advanceTimersByTimeAsync(30000);
    expect(submitSpy).toHaveBeenCalledTimes(2);
    expect(plugin._bgAssetRefreshStopped).toBe(true);
  });

  it("cancels pending background timer and skips launch when a foreground job becomes active", async () => {
    vi.useFakeTimers();
    const { plugin, submitSpy } = makePlugin([10, 5]);

    await plugin.refreshUpgradePlan();
    await vi.advanceTimersByTimeAsync(0);
    expect(submitSpy).toHaveBeenCalledTimes(1);

    // Batch 1 finishes -> schedules batch 2 in 15s
    plugin._handleDaemonPushEvent({
      event: "task.updated",
      data: { job_id: "j1", kind: "upgrade.heal", status: "succeeded" },
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(plugin._bgAssetRefreshTimer).not.toBeNull();

    // Foreground sync starts -> must cancel pending background timer immediately
    plugin._handleDaemonPushEvent({
      event: "task.updated",
      data: { job_id: "sync1", kind: "sync", status: "running" },
    });
    expect(plugin._bgAssetRefreshTimer).toBeNull();

    await vi.advanceTimersByTimeAsync(30000);
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });
});
