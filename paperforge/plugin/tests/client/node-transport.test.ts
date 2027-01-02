/**
 * NodeProcessTransport unit tests (Zero-Python native Rust daemon).
 *
 * Verifies native Rust daemon spawning, stdin payload forwarding (for
 * credentials), non-zero exit rejection, missing-daemon NO_NATIVE_DAEMON
 * handling, and sanitized PATH enrichment.
 */

import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { EventEmitter } from "events";
import * as os from "os";
import * as path from "path";
import {
  NodeProcessTransport,
  paperforgeEnrichedEnv,
} from "../../src/client/node-transport";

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
}

describe("NodeProcessTransport", () => {
  const vaultPath = "C:/mock/vault";
  const nativeDaemonPath = "/mock/bin/paperforge-daemon";
  const prevHome = process.env.PAPERFORGE_HOME;
  const prevNativePath = process.env.PAPERFORGE_NATIVE_DAEMON_PATH;
  const prevAllowVault = process.env.PAPERFORGE_ALLOW_VAULT_DAEMON;

  beforeEach(() => {
    process.env.PAPERFORGE_HOME = path.join(
      os.tmpdir(),
      `pf-isolated-node-transport-test-${process.pid}`
    );
    delete process.env.PAPERFORGE_NATIVE_DAEMON_PATH;
    delete process.env.PAPERFORGE_ALLOW_VAULT_DAEMON;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.PAPERFORGE_HOME;
    else process.env.PAPERFORGE_HOME = prevHome;
    if (prevNativePath === undefined)
      delete process.env.PAPERFORGE_NATIVE_DAEMON_PATH;
    else process.env.PAPERFORGE_NATIVE_DAEMON_PATH = prevNativePath;
    if (prevAllowVault === undefined)
      delete process.env.PAPERFORGE_ALLOW_VAULT_DAEMON;
    else process.env.PAPERFORGE_ALLOW_VAULT_DAEMON = prevAllowVault;
  });

  describe("native daemon resolution", () => {
    it("fails closed with NO_NATIVE_DAEMON when native daemon binary is absent", async () => {
      const transport = new NodeProcessTransport({
        vaultPath,
        nativeDaemonPath: null,
      });

      await expect(
        transport.execute(["probe", "ocr", "--json"])
      ).rejects.toMatchObject({
        code: "NO_NATIVE_DAEMON",
      });
      expect(transport.hasNativeDaemonRpc()).toBe(false);
    });
  });

  describe("execute", () => {
    it("spawns native paperforge-daemon with --stdio and executes subcommand", async () => {
      const mockChild = new MockChildProcess();
      const mockSpawn = vi.fn().mockReturnValue(mockChild);

      const transport = new NodeProcessTransport({
        vaultPath,
        nativeDaemonPath,
        spawnFn: mockSpawn as never,
      });

      const execPromise = transport.execute(["probe", "ocr", "--json"]);
      await Promise.resolve();

      expect(mockSpawn).toHaveBeenCalledWith(
        nativeDaemonPath,
        ["--stdio", "--idle-timeout", "300"],
        expect.objectContaining({
          cwd: os.tmpdir(),
          shell: false,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        })
      );
      expect(mockChild.writes).toHaveLength(1);
      const req = JSON.parse(mockChild.writes[0].trim()) as {
        id: number;
        vault: string;
        argv: string[];
      };
      expect(req.vault).toBe(vaultPath);
      expect(req.argv).toEqual(["probe", "ocr", "--json"]);

      mockChild.stdout.emit(
        "data",
        JSON.stringify({
          id: req.id,
          exit_code: 0,
          stdout: '{"module":"ocr","status":"ok"}',
          stderr: "",
        }) + "\n"
      );

      const result = await execPromise;
      expect(result).toBe('{"module":"ocr","status":"ok"}');
      transport.shutdownDaemon();
    });

    it("forwards stdin payload over daemon JSON-RPC (for credentials)", async () => {
      const mockChild = new MockChildProcess();
      const mockSpawn = vi.fn().mockReturnValue(mockChild);

      const transport = new NodeProcessTransport({
        vaultPath,
        nativeDaemonPath,
        spawnFn: mockSpawn as never,
      });

      const execPromise = transport.execute(["auth", "set", "ocr", "--stdin"], {
        stdin: "secret-token-123\n",
      });
      await Promise.resolve();

      const req = JSON.parse(mockChild.writes[0].trim()) as {
        id: number;
        stdin: string;
      };
      expect(req.stdin).toBe("secret-token-123\n");

      mockChild.stdout.emit(
        "data",
        JSON.stringify({
          id: req.id,
          exit_code: 0,
          stdout: '{"ok":true}',
          stderr: "",
        }) + "\n"
      );
      await execPromise;
      transport.shutdownDaemon();
    });

    it("rejects with exit code and stderr on non-zero daemon reply", async () => {
      const mockChild = new MockChildProcess();
      const mockSpawn = vi.fn().mockReturnValue(mockChild);

      const transport = new NodeProcessTransport({
        vaultPath,
        nativeDaemonPath,
        spawnFn: mockSpawn as never,
      });
      const execPromise = transport.execute(["failing", "command"]);
      await Promise.resolve();

      const req = JSON.parse(mockChild.writes[0].trim()) as { id: number };
      mockChild.stdout.emit(
        "data",
        JSON.stringify({
          id: req.id,
          exit_code: 1,
          stdout: "",
          stderr: "Error: command failed",
        }) + "\n"
      );

      await expect(execPromise).rejects.toMatchObject({
        message: "Error: command failed",
        exitCode: 1,
        stderr: "Error: command failed",
        technicalDetail: expect.stringMatching(
          /PaperForge command failed \(exit code 1\)/
        ),
      });
      transport.shutdownDaemon();
    });
  });

  describe("paperforgeEnrichedEnv", () => {
    it("preserves active PATH ahead of fallback system directories", () => {
      const prevPath = process.env.PATH;
      const customBin = "/custom/priority-bin/bin";
      process.env.PATH = prevPath
        ? `${customBin}${path.delimiter}${prevPath}`
        : customBin;
      try {
        const enriched = paperforgeEnrichedEnv();
        const parts = (enriched.PATH ?? "").split(path.delimiter);
        expect(parts[0]).toBe(customBin);
        for (const fallback of [
          "/usr/bin",
          "/usr/local/bin",
          "/opt/homebrew/bin",
        ]) {
          const idx = parts.indexOf(fallback);
          if (idx !== -1) {
            expect(idx).toBeGreaterThan(0);
          }
        }
      } finally {
        if (prevPath === undefined) delete process.env.PATH;
        else process.env.PATH = prevPath;
      }
    });
  });
});
