import "obsidian-test-mocks/jest-setup";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { NodeProcessTransport } from "../src/client/node-transport";
import { renderAssetUpgradeCard } from "../src/views/asset-upgrade-card";

beforeAll(() => {
  const proto = globalThis.document?.defaultView?.HTMLElement
    ?.prototype as unknown as Record<string, unknown> | undefined;
  if (!proto) return;
  if (!("createDiv" in proto)) {
    proto.createDiv = function (
      this: HTMLElement,
      opts?: Record<string, unknown>
    ) {
      return (
        this as unknown as {
          createEl: (t: string, o?: Record<string, unknown>) => HTMLElement;
        }
      ).createEl("div", opts);
    };
  }
  if (!("createSpan" in proto)) {
    proto.createSpan = function (
      this: HTMLElement,
      opts?: Record<string, unknown>
    ) {
      return (
        this as unknown as {
          createEl: (t: string, o?: Record<string, unknown>) => HTMLElement;
        }
      ).createEl("span", opts);
    };
  }
});

function makeFakeDaemonChild(): ChildProcess {
  const child = new EventEmitter() as unknown as ChildProcess;
  const stdout = new EventEmitter() as NodeJS.ReadableStream & {
    setEncoding?: (enc: string) => void;
  };
  stdout.setEncoding = () => undefined;
  const stderr = new EventEmitter();
  const stdinWrites: string[] = [];
  const stdin = {
    destroyed: false,
    write: vi.fn((chunk: string) => {
      stdinWrites.push(chunk);
      return true;
    }),
    end: vi.fn(),
  };
  (child as unknown as Record<string, unknown>).stdout = stdout;
  (child as unknown as Record<string, unknown>).stderr = stderr;
  (child as unknown as Record<string, unknown>).stdin = stdin;
  (child as unknown as Record<string, unknown>).exitCode = null;
  (child as unknown as Record<string, unknown>).signalCode = null;
  (child as unknown as Record<string, unknown>).pid = 99999;
  (child as unknown as Record<string, unknown>).kill = vi.fn();
  return child;
}

describe("NodeProcessTransport timeout protection for active daemon work", () => {
  it("does NOT shut down daemon on RPC timeout while runtime.update job is active", async () => {
    vi.useFakeTimers();
    const fakeChild = makeFakeDaemonChild();
    const spawnFn = vi.fn(() => fakeChild);
    const transport = new NodeProcessTransport({
      vaultPath: "D:\\vault",
      useDaemon: true,
      nativeDaemonPath: "C:\\bin\\paperforge-daemon.exe",
      spawnFn: spawnFn as unknown as typeof import("node:child_process").spawn,
    });
    vi.spyOn(
      transport as unknown as { _resolveDaemonTarget: () => Promise<unknown> },
      "_resolveDaemonTarget"
    ).mockResolvedValue({
      path: "/fake/paperforge-daemon",
      args: [],
      nativeBin: "/fake/paperforge-daemon",
      pythonWorkerExe: null,
    });

    const shutdownSpy = vi.spyOn(transport, "shutdownDaemon");

    // Start an RPC that creates the daemon session
    const tInternal = transport as unknown as {
      _rpcOnce: (p: Record<string, unknown>, t: number) => Promise<string>;
    };
    const rpcPromise = tInternal._rpcOnce({ op: "probe" }, 500);
    // Flush microtasks so _resolveDaemonTarget -> _ensureDaemonSession completes
    await Promise.resolve();
    await Promise.resolve();
    shutdownSpy.mockClear();
    // Simulate incoming task.updated push event for an active runtime.update job
    fakeChild.stdout!.emit(
      "data",
      JSON.stringify({
        event: "task.updated",
        data: {
          job_id: "rt_1",
          kind: "runtime.update",
          status: "running",
        },
      }) + "\n"
    );

    const errPromise = rpcPromise.catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(600);
    const err = await errPromise;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("timed out");
    expect(shutdownSpy).not.toHaveBeenCalled();

    // Once the runtime.update job finishes, a subsequent idle RPC timeout DOES shut down
    fakeChild.stdout!.emit(
      "data",
      JSON.stringify({
        event: "task.updated",
        data: {
          job_id: "rt_1",
          kind: "runtime.update",
          status: "succeeded",
        },
      }) + "\n"
    );
    const rpc2 = tInternal
      ._rpcOnce({ op: "probe" }, 500)
      .catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(600);
    await rpc2;
    expect(shutdownSpy).toHaveBeenCalledTimes(1);

    vi.useRealTimers();
  });
});

describe("renderAssetUpgradeCard running state background hint", () => {
  it("renders progress and background-safe close hint when running", () => {
    const host = document.createElement("div");
    const card = renderAssetUpgradeCard(host, {
      isRunning: true,
      localRebuildable: 952,
      totalPapers: 1358,
      pipelineVersion: "2.1.0",
      progress: { current: 203, total: 952, key: "4M3K4W7C" },
      canStop: true,
      onStop: () => undefined,
    });
    expect(card).not.toBeNull();
    expect(card!.querySelector(".pf-bg-safe-hint")?.textContent).toBeTruthy();
    expect(card!.textContent).toContain("203/952");
  });
});
