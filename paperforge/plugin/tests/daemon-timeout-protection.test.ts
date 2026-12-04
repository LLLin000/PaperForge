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

  it("protects daemon when job.submit is in-flight or accepted before task.updated arrives", async () => {
    vi.useFakeTimers();
    const fakeChild = makeFakeDaemonChild();
    const transport = new NodeProcessTransport({
      vaultPath: "D:\\vault",
      useDaemon: true,
      nativeDaemonPath: "C:\\bin\\paperforge-daemon.exe",
      spawnFn: vi.fn(
        () => fakeChild
      ) as unknown as typeof import("node:child_process").spawn,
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
    const tInternal = transport as unknown as {
      _rpcOnce: (p: Record<string, unknown>, t: number) => Promise<string>;
    };

    // Submit a background OCR job (id=1) — still in-flight, no task.updated yet
    const submitPromise = tInternal._rpcOnce(
      { op: "job.submit", kind: "ocr" },
      5000
    );
    await Promise.resolve();
    await Promise.resolve();
    shutdownSpy.mockClear();

    // Concurrent probe (id=2) times out while job.submit is in-flight
    const probe1 = tInternal._rpcOnce({ op: "probe" }, 400).catch((e) => e);
    await vi.advanceTimersByTimeAsync(500);
    await probe1;
    expect(shutdownSpy).not.toHaveBeenCalled();

    // Daemon acknowledges job.submit (id=1) BEFORE any task.updated push arrives
    fakeChild.stdout!.emit(
      "data",
      JSON.stringify({
        id: 1,
        exit_code: 0,
        stdout: JSON.stringify({
          accepted: true,
          job: { job_id: "ocr_9", kind: "ocr", status: "queued" },
        }),
        stderr: "",
      }) + "\n"
    );
    await submitPromise;

    // Subsequent probe timeout is still protected via job.submit response hydration
    const probe2 = tInternal._rpcOnce({ op: "probe" }, 400).catch((e) => e);
    await vi.advanceTimersByTimeAsync(500);
    await probe2;
    expect(shutdownSpy).not.toHaveBeenCalled();

    vi.useRealTimers();
  });

  it("hydrates active background jobs on reconnect via job.list", async () => {
    vi.useFakeTimers();
    const fakeChild = makeFakeDaemonChild();
    const transport = new NodeProcessTransport({
      vaultPath: "D:\\vault",
      useDaemon: true,
      nativeDaemonPath: "C:\\bin\\paperforge-daemon.exe",
      spawnFn: vi.fn(
        () => fakeChild
      ) as unknown as typeof import("node:child_process").spawn,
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
    const tInternal = transport as unknown as {
      _rpcOnce: (p: Record<string, unknown>, t: number) => Promise<string>;
    };

    const listPromise = tInternal._rpcOnce(
      { op: "job.list", include_recent: false },
      5000
    );
    await Promise.resolve();
    await Promise.resolve();
    shutdownSpy.mockClear();

    fakeChild.stdout!.emit(
      "data",
      JSON.stringify({
        id: 1,
        exit_code: 0,
        stdout: JSON.stringify({
          active: [{ job_id: "bg_42", kind: "index.run", status: "running" }],
          recent: [],
        }),
        stderr: "",
      }) + "\n"
    );
    await listPromise;

    const probeErr = tInternal._rpcOnce({ op: "probe" }, 400).catch((e) => e);
    await vi.advanceTimersByTimeAsync(500);
    await probeErr;
    expect(shutdownSpy).not.toHaveBeenCalled();

    vi.useRealTimers();
  });

  it("protects active Index/OCR stream on concurrent RPC timeout and settles cooperative cancel cleanly", async () => {
    vi.useFakeTimers();
    const fakeChild = makeFakeDaemonChild();
    const transport = new NodeProcessTransport({
      vaultPath: "D:\\vault",
      useDaemon: true,
      nativeDaemonPath: "C:\\bin\\paperforge-daemon.exe",
      spawnFn: vi.fn(
        () => fakeChild
      ) as unknown as typeof import("node:child_process").spawn,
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
    const tInternal = transport as unknown as {
      _rpcOnce: (p: Record<string, unknown>, t: number) => Promise<string>;
      _streamViaDaemon: (
        target: {
          path: string;
          args: string[];
          nativeBin?: string | null;
          pythonWorkerExe?: string | null;
        },
        argv: string[],
        options: unknown,
        queue: { push: (ev: unknown) => void; finish: () => void },
        registerCancel: (cancelFn: () => void) => void
      ) => Promise<{ cancelled: boolean }>;
    };

    let cancelFn: (() => void) | undefined;
    const streamPromise = tInternal._streamViaDaemon(
      {
        path: "/fake/paperforge-daemon",
        args: [],
        nativeBin: "/fake/paperforge-daemon",
        pythonWorkerExe: null,
      },
      ["action", "run", "index.run"],
      undefined,
      { push: () => undefined, finish: () => undefined },
      (fn) => {
        cancelFn = fn;
      }
    );
    await Promise.resolve();
    await Promise.resolve();
    shutdownSpy.mockClear();

    const stdinMock = fakeChild.stdin as unknown as {
      write: ReturnType<typeof vi.fn>;
    };
    const sentReq = JSON.parse(
      String(stdinMock.write.mock.calls[0]?.[0] ?? "{}")
    ) as { stream_id?: string };
    const streamId = sentReq.stream_id!;

    // Ack job.stream (id=1)
    fakeChild.stdout!.emit(
      "data",
      JSON.stringify({
        id: 1,
        exit_code: 0,
        stdout: JSON.stringify({ accepted: true, job_id: "idx_1" }),
        stderr: "",
      }) + "\n"
    );
    await Promise.resolve();

    // Concurrent RPC timeout must NOT kill the active stream
    const probeErr = tInternal._rpcOnce({ op: "probe" }, 400).catch((e) => e);
    await vi.advanceTimersByTimeAsync(500);
    await probeErr;
    expect(shutdownSpy).not.toHaveBeenCalled();

    // Trigger cooperative cancellation and emit daemon stream.end
    expect(cancelFn).toBeTypeOf("function");
    cancelFn!();
    fakeChild.stdout!.emit(
      "data",
      JSON.stringify({
        event: "stream.end",
        stream_id: streamId,
        exit_code: 130,
        cancelled: true,
      }) + "\n"
    );
    const outcome = await streamPromise;
    expect(outcome.cancelled).toBe(true);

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
