import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "events";
import { spawn as nodeSpawn } from "child_process";
import { NodeProcessTransport } from "../../src/client/node-transport";

class MockStream extends EventEmitter {
  public setEncoding = vi.fn();
}

class MockChildProcess extends EventEmitter {
  public stdout = new MockStream();
  public stderr = new MockStream();
  public writes: string[] = [];
  public stdin = {
    write: vi.fn((chunk: string) => {
      this.writes.push(chunk);
      return true;
    }),
    end: vi.fn(),
  };
  public exitCode: number | null = null;
  public signalCode: NodeJS.Signals | null = null;
  public kill = vi.fn(() => {
    this.exitCode = 0;
    return true;
  });
  public pid: number | undefined;
}

describe("execute child reaping", () => {
  const nativeDaemonPath = "/mock/bin/paperforge-daemon";

  it("removes a daemon child from the registry on exit", async () => {
    const mockChild = new MockChildProcess();
    const mockSpawn = vi.fn().mockReturnValue(mockChild);
    const transport = new NodeProcessTransport({
      vaultPath: "C:/mock/vault",
      nativeDaemonPath,
      spawnFn: mockSpawn as never,
    });

    const execPromise = transport.execute(["probe", "ocr", "--json"]);
    await Promise.resolve();

    const registry = NodeProcessTransport.executeChildren;
    expect(registry.has(mockChild as never)).toBe(true);

    const req = JSON.parse(mockChild.writes[0].trim()) as { id: number };
    mockChild.stdout.emit(
      "data",
      JSON.stringify({ id: req.id, exit_code: 0, stdout: "{}", stderr: "" }) +
        "\n"
    );
    await execPromise;
    transport.shutdownDaemon();
    expect(registry.has(mockChild as never)).toBe(false);
  });

  it("removes nothing (no leak) when spawn throws", async () => {
    const mockSpawn = vi.fn(() => {
      throw new Error("spawn failed");
    });
    const transport = new NodeProcessTransport({
      vaultPath: "C:/mock/vault",
      nativeDaemonPath,
      spawnFn: mockSpawn as never,
    });

    await expect(
      transport.execute(["probe", "ocr", "--json"])
    ).rejects.toThrow(/spawn failed|Failed to spawn/);

    expect(NodeProcessTransport.executeChildren.size).toBe(0);
  });

  it("kills the daemon on timeout when no protected work is active", async () => {
    vi.useFakeTimers();
    try {
      const mockChild = new MockChildProcess();
      mockChild.pid = 4242;
      const mockSpawn = vi.fn().mockReturnValue(mockChild);
      const transport = new NodeProcessTransport({
        vaultPath: "C:/mock/vault",
        nativeDaemonPath,
        spawnFn: mockSpawn as never,
      });

      const execPromise = transport.execute(["probe", "library", "--json"], {
        timeoutMs: 100,
      });
      await Promise.resolve();

      vi.advanceTimersByTime(150);

      await expect(execPromise).rejects.toMatchObject({ timedOut: true });
      expect(NodeProcessTransport.executeChildren.has(mockChild as never)).toBe(
        false
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("reaps a real long-running child on plugin-style unload", async () => {
    const child = nodeSpawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 100000)"],
      { windowsHide: true, stdio: "ignore" }
    );

    NodeProcessTransport.executeChildren.add(child as never);
    expect(NodeProcessTransport.executeChildren.has(child as never)).toBe(true);

    NodeProcessTransport.reapAllExecuteChildren();
    expect(NodeProcessTransport.executeChildren.has(child as never)).toBe(
      false
    );

    const exited = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 5000);
      child.on("exit", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    expect(exited).toBe(true);
  });
});
