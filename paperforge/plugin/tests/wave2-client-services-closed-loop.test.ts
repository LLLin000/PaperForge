import * as crypto from "crypto";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as zlib from "zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DAEMON_GRACEFUL_SHUTDOWN_TIMEOUT_MS,
  NodeProcessTransport,
  runLongTask,
} from "../src/client/node-transport";
import {
  PaperForgeClient,
  parseRetrievalMeta,
} from "../src/client/paperforge-client";
import type { Transport } from "../src/client/transport";
import { DEFAULT_SETTINGS } from "../src/constants";
import { setLanguage } from "../src/i18n";
import {
  companionBinDir,
  ensureCompanionBinary,
  ensureSkillsBundleDownloaded,
  getLastCompanionBinaryError,
  managedCompanionBinaryPath,
  replaceFileAtomicWithRetry,
  skillsBundleDir,
} from "../src/services/companion-bins";
import { formatHumanError } from "../src/services/feedback";
import {
  ensureNativeDaemonDownloaded,
  envWithProxyOverride,
  getLastNativeDaemonError,
  nativeDaemonAssetName,
  nativeDaemonMetaFile,
  readNativeDaemonMeta,
} from "../src/services/native-daemon";
import {
  legacyEmbeddingSecretIds,
  migrateLegacySecret,
  type SecretAccess,
} from "../src/services/secret-storage";
import { resolveUiReaction } from "../src/services/ui-reaction-registry";

class MockStream extends EventEmitter {
  setEncoding = vi.fn();
}

class MockChild extends EventEmitter {
  pid = 43210;
  stdout = new MockStream();
  stderr = new MockStream();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  writes: string[] = [];
  destroyed = false;
  kill = vi.fn(() => {
    this.exitCode = 0;
    return true;
  });
  stdin = {
    destroyed: false,
    write: vi.fn((chunk: string) => {
      this.writes.push(chunk);
      return true;
    }),
    end: vi.fn(),
  };
}

function sha256(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex").toLowerCase();
}

function makeTarGz(
  entries: Array<{ name: string; content: string; mode?: number }>
): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.content, "utf-8");
    const hdr = Buffer.alloc(512, 0);
    hdr.write(entry.name, 0, Math.min(100, entry.name.length), "utf-8");
    hdr.write(
      (entry.mode ?? 0o644).toString(8).padStart(7, "0") + "\0",
      100,
      8
    );
    hdr.write("0000000\0", 108, 8);
    hdr.write("0000000\0", 116, 8);
    hdr.write(data.length.toString(8).padStart(11, "0") + "\0", 124, 12);
    hdr.write("00000000000\0", 136, 12);
    hdr.write("        ", 148, 8);
    hdr[156] = "0".charCodeAt(0);
    hdr.write("ustar\0", 257, 6);
    hdr.write("00", 263, 2);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i];
    hdr.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
    blocks.push(hdr);
    if (data.length > 0) {
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

const tempDirs: string[] = [];
function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-w2-cs-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Wave 2 client & services closed-loop regressions", () => {
  it("GAP-PROTO-06: graceful shutdown waits >= 2000ms and spawns detached on POSIX", () => {
    expect(DAEMON_GRACEFUL_SHUTDOWN_TIMEOUT_MS).toBeGreaterThanOrEqual(2000);

    const child = new MockChild();
    const spawnFn = vi.fn().mockReturnValue(child);
    const transport = new NodeProcessTransport({
      vaultPath: "/tmp/vault",
      nativeDaemonPath: "/mock/bin/paperforge-daemon",
      spawnFn: spawnFn as unknown as typeof import("child_process").spawn,
    });

    void transport.execute(["probe", "ocr", "--json"]).catch(() => undefined);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    const spawnOpts = spawnFn.mock.calls[0][2] as { detached?: boolean };
    if (process.platform !== "win32") {
      expect(spawnOpts.detached).toBe(true);
    }

    const longChild = new MockChild();
    const longSpawn = vi.fn().mockReturnValue(longChild);
    const handle = runLongTask("python3", [], "/tmp/vault", ["sync"], {
      onEvent: () => undefined,
      spawnFn: longSpawn as unknown as typeof import("child_process").spawn,
    });
    const longOpts = longSpawn.mock.calls[0][2] as { detached?: boolean };
    if (process.platform !== "win32") {
      expect(longOpts.detached).toBe(true);
    }
    longChild.exitCode = 0;
    longChild.emit("close", 0);
    return handle.promise.then(() => transport.shutdownDaemon(true));
  });

  it("GAP-PROTO-07: rpc() honors backoff, stream.chunk isolates callback throws, ack timeout cancels, and env forwards sanitized", async () => {
    vi.useFakeTimers();

    // 1. rpc() enters and honors backoff
    let now = 1000;
    const broken = new MockChild();
    broken.stdin.write = vi.fn((chunk: string) => {
      broken.writes.push(chunk);
      queueMicrotask(() => {
        broken.exitCode = 1;
        broken.emit("close", 1);
      });
      return true;
    });
    const spawnBackoff = vi.fn().mockReturnValue(broken);
    const tBackoff = new NodeProcessTransport({
      vaultPath: "/tmp/v",
      nativeDaemonPath: "/mock/bin/paperforge-daemon",
      spawnFn: spawnBackoff as unknown as typeof import("child_process").spawn,
      clock: () => now,
      daemonBackoffDelaysMs: [5000],
    });
    await expect(tBackoff.rpc({ op: "daemon.health" })).rejects.toMatchObject({
      daemonUnavailable: true,
    });
    await expect(tBackoff.rpc({ op: "daemon.health" })).rejects.toMatchObject({
      daemonUnavailable: true,
    });
    expect(spawnBackoff).toHaveBeenCalledTimes(1);

    // 2. stream.chunk isolates throwing UI callback & env forwards sanitized
    const child = new MockChild();
    const spawnOk = vi.fn().mockReturnValue(child);
    const tStream = new NodeProcessTransport({
      vaultPath: "/tmp/v",
      nativeDaemonPath: "/mock/bin/paperforge-daemon",
      spawnFn: spawnOk as unknown as typeof import("child_process").spawn,
    });

    const handle = tStream.stream(["sync"], {
      env: {
        CUSTOM_FLAG: "1",
        OPENAI_API_KEY: "secret-should-be-stripped",
        PYTHONPATH: "/bad/path",
      },
      onEvent: () => {
        throw new Error("UI render blew up");
      },
    });
    // Wait a microtask for _streamViaDaemon to write reqLine
    await Promise.resolve();
    const req = JSON.parse(child.writes[0].trim()) as {
      id: number;
      stream_id: string;
      env?: Record<string, string>;
    };
    expect(req.env).toEqual({ CUSTOM_FLAG: "1" });
    child.stdout.emit(
      "data",
      JSON.stringify({
        id: req.id,
        exit_code: 0,
        stdout: JSON.stringify({ accepted: true, job_id: "j1" }),
      }) + "\n"
    );
    child.stdout.emit(
      "data",
      JSON.stringify({
        event: "stream.chunk",
        stream_id: req.stream_id,
        line: JSON.stringify({
          schema_version: 1,
          event: "result",
          operation: "sync",
          result: { ok: true },
        }),
      }) +
        "\n" +
        JSON.stringify({
          event: "stream.end",
          stream_id: req.stream_id,
          exit_code: 0,
          job_id: "j1",
        }) +
        "\n"
    );
    const outcome = await handle.outcome;
    expect(outcome.ok).toBe(true);

    // 3. job.stream 15s ack timeout emits best-effort job.cancel
    const timedOutHandle = tStream.stream(["ocr"]);
    await Promise.resolve();
    const req2 = JSON.parse(child.writes[1].trim()) as { stream_id: string };
    vi.advanceTimersByTime(15000);
    await expect(timedOutHandle.outcome).rejects.toThrow(
      /job\.stream RPC timed out/i
    );
    const cancelFrame = child.writes
      .map((w) => JSON.parse(w.trim()) as { op?: string; stream_id?: string })
      .find((m) => m.op === "job.cancel" && m.stream_id === req2.stream_id);
    expect(cancelFrame).toBeDefined();

    // 4. execute() forwards sanitized env
    const execPromise = tStream.execute(["config", "paths", "--json"], {
      env: {
        PF_EXTRA: "ok",
        PAPERFORGE_CREDENTIAL_OCR__DEFAULT: "strip-me",
        PYTHONHOME: "/bad",
      },
    });
    const execReq = JSON.parse(
      child.writes[child.writes.length - 1].trim()
    ) as { id: number; env?: Record<string, string> };
    expect(execReq.env).toEqual({ PF_EXTRA: "ok" });
    child.stdout.emit(
      "data",
      JSON.stringify({ id: execReq.id, exit_code: 0, stdout: "{}" }) + "\n"
    );
    await execPromise;
    tStream.shutdownDaemon(true);
  });

  it("GAP-PROTO-01: ensureSkillsBundleDownloaded verifies SHA-256, extracts to <daemon_dir>/skills/paperforge, and skips traversal/pycache", async () => {
    const home = makeTempHome();
    const tag = "2.1.0";
    const archive = makeTarGz([
      { name: "paperforge/SKILL.md", content: "# PaperForge Skill\n" },
      { name: "paperforge/scripts/pf_deep.py", content: "print('ok')\n" },
      { name: "paperforge/__pycache__/bad.pyc", content: "junk" },
      { name: "../escape.txt", content: "evil" },
    ]);
    const digest = sha256(archive);
    const checksumTxt = `${digest}  paperforge-skills-${tag}.tar.gz\n`;

    const fetchBuffer = vi.fn(async (url: string) => {
      if (url.endsWith("/checksums.txt")) return Buffer.from(checksumTxt);
      if (url.endsWith(`/paperforge-skills-${tag}.tar.gz`)) return archive;
      throw new Error(`Unexpected URL: ${url}`);
    });

    const res1 = await ensureSkillsBundleDownloaded(`v${tag}`, {
      home,
      fetchBuffer,
    });
    expect(res1.ok).toBe(true);
    expect(res1.downloaded).toBe(true);
    expect(res1.dir).toBe(skillsBundleDir(home));
    expect(fs.existsSync(path.join(res1.dir!, "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(res1.dir!, "scripts", "pf_deep.py"))).toBe(
      true
    );
    expect(fs.existsSync(path.join(res1.dir!, "__pycache__", "bad.pyc"))).toBe(
      false
    );
    expect(fs.existsSync(path.join(companionBinDir(home), "escape.txt"))).toBe(
      false
    );

    // Second call fast-paths without network
    fetchBuffer.mockClear();
    const res2 = await ensureSkillsBundleDownloaded(tag, { home, fetchBuffer });
    expect(res2.ok).toBe(true);
    expect(res2.downloaded).toBe(false);
    expect(fetchBuffer).not.toHaveBeenCalled();

    // Checksum mismatch fails closed
    const badHome = makeTempHome();
    const badRes = await ensureSkillsBundleDownloaded(tag, {
      home: badHome,
      fetchBuffer: async (url) => {
        if (url.endsWith("/checksums.txt")) {
          return Buffer.from(
            `${"0".repeat(64)}  paperforge-skills-${tag}.tar.gz\n`
          );
        }
        return archive;
      },
    });
    expect(badRes.ok).toBe(false);
    expect(badRes.errorCode).toBe("CHECKSUM_FAILED");
  });

  it("GAP-SET-04 & GAP-SET-08: proxy override, Windows-safe rename, companion diagnostics/bundle check, and daemon onReplace", async () => {
    // GAP-SET-04
    const baseEnv = { PATH: "/usr/bin" };
    expect(envWithProxyOverride(baseEnv, undefined)).toBe(baseEnv);
    expect(
      envWithProxyOverride(baseEnv, "http://127.0.0.1:7890")
    ).toMatchObject({
      PAPERFORGE_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      HTTP_PROXY: "http://127.0.0.1:7890",
    });

    // GAP-SET-08: replaceFileAtomicWithRetry handles EBUSY by moving target to .old
    const dir = makeTempHome();
    const dest = path.join(dir, "tool.exe");
    const tmp = path.join(dir, "tool.exe.tmp");
    fs.writeFileSync(dest, "old-bytes");
    fs.writeFileSync(tmp, "new-bytes");
    let injectedBusy = false;
    replaceFileAtomicWithRetry(tmp, dest, {
      maxRetries: 1,
      retryDelayMs: 0,
      renameFn: (oldP, newP) => {
        if (!injectedBusy && oldP === tmp && newP === dest) {
          injectedBusy = true;
          const e = new Error("busy") as NodeJS.ErrnoException;
          e.code = "EBUSY";
          throw e;
        }
        fs.renameSync(oldP, newP);
      },
    });
    expect(injectedBusy).toBe(true);
    expect(fs.readFileSync(dest, "utf-8")).toBe("new-bytes");

    // GAP-SET-08: companion diagnostics preserved & missing bundle assets defeat 12h fast-path
    const home = makeTempHome();
    const diags: string[] = [];
    const failRes = await ensureCompanionBinary("paperforge-trans", {
      home,
      platform: "linux",
      arch: "x64",
      fetchBuffer: async () => {
        throw new Error("network boom 503");
      },
      onDiagnostic: (m) => diags.push(m),
    });
    expect(failRes).toBeNull();
    expect(getLastCompanionBinaryError("paperforge-trans")).toContain(
      "network boom 503"
    );
    expect(diags[0]).toContain("network boom 503");

    // Seed paperforge-trans binary + fresh meta WITHOUT fonts/ or libpdfium.so
    const transPath = managedCompanionBinaryPath(
      "paperforge-trans",
      home,
      "linux"
    );
    fs.mkdirSync(path.dirname(transPath), { recursive: true });
    const dummyBin = Buffer.from("dummy-trans");
    fs.writeFileSync(transPath, dummyBin);
    fs.writeFileSync(
      path.join(path.dirname(transPath), ".trans-meta.json"),
      JSON.stringify({
        tag: "v0.4.4",
        sha256: sha256(dummyBin),
        binaryPath: transPath,
        checkedAt: Date.now(),
      })
    );
    const probeFetch = vi.fn(async () => {
      throw new Error("checked-remote");
    });
    await ensureCompanionBinary("paperforge-trans", {
      home,
      platform: "linux",
      arch: "x64",
      useRemoteTtl: true,
      fetchBuffer: probeFetch,
    });
    // Must have bypassed fast-path to verify/re-download missing fonts/ & libpdfium.so
    expect(probeFetch).toHaveBeenCalled();

    // GAP-SET-08: native-daemon calls onReplace even when upgrading to a different versioned path
    const dHome = makeTempHome();
    const dAsset = nativeDaemonAssetName("linux", "x64")!;
    const v1Buf = Buffer.from("daemon-v1");
    const v2Buf = Buffer.from("daemon-v2");
    const p1 = await ensureNativeDaemonDownloaded("2.0.1", {
      home: dHome,
      platform: "linux",
      arch: "x64",
      fetchBuffer: async (url) =>
        url.endsWith("/checksums.txt")
          ? Buffer.from(`${sha256(v1Buf)}  ${dAsset}\n`)
          : v1Buf,
    });
    expect(p1).toBeTruthy();
    expect(readNativeDaemonMeta(dHome, "linux")?.tag).toBe("2.0.1");
    const onReplace = vi.fn(async (swapFn: () => Promise<void> | void) => {
      await swapFn();
    });
    const p2 = await ensureNativeDaemonDownloaded("2.0.2", {
      home: dHome,
      platform: "linux",
      arch: "x64",
      checkVersionUpdate: true,
      onReplace,
      fetchBuffer: async (url) =>
        url.endsWith("/checksums.txt")
          ? Buffer.from(`${sha256(v2Buf)}  ${dAsset}\n`)
          : v2Buf,
    });
    expect(p2).not.toBe(p1);
    expect(onReplace).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(nativeDaemonMetaFile(dHome, "linux"))).toBe(true);

    // Diagnostic recorded on native-daemon failure
    const dDiag: string[] = [];
    await ensureNativeDaemonDownloaded("2.0.3", {
      home: makeTempHome(),
      platform: "linux",
      arch: "x64",
      onDiagnostic: (m) => dDiag.push(m),
      fetchBuffer: async () => {
        throw new Error("daemon mirror timeout");
      },
    });
    expect(getLastNativeDaemonError()).toContain("daemon mirror timeout");
    expect(dDiag[0]).toContain("daemon mirror timeout");
  });

  it("GAP-SET-03c, GAP-SET-05, GAP-SET-09, GAP-SET-12, GAP-SET-14, GAP-UPG-05", async () => {
    expect(DEFAULT_SETTINGS.mineru_ocr_mode).toBe("auto");

    const execute = vi.fn(async (argv: string[]) => {
      if (argv[0] === "auth" && argv[1] === "status") {
        return JSON.stringify({
          ok: true,
          command: "auth.status",
          data: {
            credentials: [
              { kind: "ocr", state: "available" },
              { kind: "embedding", state: "missing" },
              { kind: "easyscholar", state: "backend_locked" },
              { kind: "trans", state: "permission_denied" },
            ],
          },
        });
      }
      if (argv[0] === "auth" && argv[1] === "delete") {
        return JSON.stringify({
          ok: true,
          command: "auth.delete",
          data: { deleted: true },
        });
      }
      return JSON.stringify({ ok: true, data: {} });
    });
    const rpc = vi.fn(async (payload: Record<string, unknown>) => {
      if (payload.op === "storage.snapshot") {
        return JSON.stringify({
          native_engine: true,
          native_engine_v2: true,
          buckets: { library_bytes: 123, cache_bytes: 45 },
        });
      }
      if (payload.op === "native.provider.models") {
        throw new Error("connection refused");
      }
      throw new Error(`Unexpected rpc: ${String(payload.op)}`);
    });
    const transport: Transport = {
      execute,
      stream: vi.fn() as unknown as Transport["stream"],
      rpc,
    };
    const client = new PaperForgeClient({ transport });

    // GAP-SET-03c
    const status = await client.authStatusAll();
    expect(status.ocr).toBe(true);
    expect(status.embedding).toBe(false);
    expect(status.easyscholar).toBeUndefined();
    expect(status.trans).toBeUndefined();
    expect(status.backendLocked).toBe(true);
    expect(status.states).toEqual({
      ocr: "configured",
      embedding: "missing",
      easyscholar: "unknown",
      trans: "unknown",
    });

    // GAP-SET-09: authDeleteSecret & nativeProviderModels
    expect(await client.authDeleteSecret("ocr")).toBe(true);
    expect(execute).toHaveBeenCalledWith(
      ["auth", "delete", "ocr", "--yes", "--json"],
      undefined
    );
    const models = await client.nativeProviderModels({
      baseUrl: "http://127.0.0.1:11434/v1",
      service: "trans",
    });
    expect(models).toMatchObject({
      ok: false,
      models: [],
      error_code: "RPC_ERROR",
    });
    expect(models?.error).toContain("connection refused");

    // GAP-UPG-05: storageSnapshot accepts vault_world live snapshot
    const snap = await client.storageSnapshot(false);
    expect(snap.native_engine).toBe(true);
    expect(execute).not.toHaveBeenCalledWith(
      expect.arrayContaining(["storage"]),
      expect.anything()
    );

    // GAP-SET-12: CREDENTIAL_* underscore normalization
    setLanguage({} as never, "en");
    const lockedEn = resolveUiReaction({
      code: "CREDENTIAL_BACKEND_LOCKED",
      stage: "save",
      hasInlineSlot: true,
    });
    expect(lockedEn.humanMessage).toContain("locked");
    setLanguage({} as never, "zh");
    const deniedZh = resolveUiReaction({
      code: "CREDENTIAL_PERMISSION_DENIED",
      stage: "save",
      hasInlineSlot: true,
    });
    expect(deniedZh.humanMessage).toContain("拒绝访问");

    // GAP-SET-14: verifyCredential readback + all legacy IDs processed
    const [hashedId, globalId] = await legacyEmbeddingSecretIds(
      "https://api.example.com/v1",
      "text-embedding-3-small"
    );
    const store = new Map<string, string>([
      [hashedId, "same-secret"],
      [globalId, "same-secret"],
    ]);
    const ss: SecretAccess = {
      getSecret: vi.fn(async (id) => store.get(id) ?? null),
      setSecret: vi.fn(async (id, val) => {
        store.set(id, val);
      }),
    };
    const failedVerify = await migrateLegacySecret(
      "embedding",
      ss,
      {
        writeCredential: async () => true,
        verifyCredential: async () => false,
      },
      { baseUrl: "https://api.example.com/v1", model: "text-embedding-3-small" }
    );
    expect(failedVerify.migrated).toEqual([]);
    expect(failedVerify.warnings.length).toBeGreaterThan(0);
    expect(ss.setSecret).not.toHaveBeenCalled();

    const okMig = await migrateLegacySecret(
      "embedding",
      ss,
      {
        writeCredential: async () => true,
        verifyCredential: async () => true,
      },
      { baseUrl: "https://api.example.com/v1", model: "text-embedding-3-small" }
    );
    expect(okMig.migrated).toEqual([hashedId, globalId]);
    expect(store.get(hashedId)).toBe("");
    expect(store.get(globalId)).toBe("");
  });

  it("GAP-SEARCH-02, GAP-SEARCH-08, GAP-ANNO-14b", async () => {
    const meta = parseRetrievalMeta({ mode: "fts_fallback", fallback: true });
    expect(meta.degraded).toBe(true);
    expect(meta.crosslingualRetrieval).toBe(false);
    expect(meta.degradedReason).toBe("fts_fallback");

    // nativeEmbedSearch propagates errors; retrieve() catches and marks fts_fallback honestly
    const rpc = vi
      .fn()
      .mockResolvedValueOnce(
        JSON.stringify({
          ok: true,
          command: "native.embed.search",
          data: {
            mode: "fts_fallback",
            fallback: true,
            hits: [
              {
                doc_id: "P1",
                unit_id: "u1",
                kind: "body",
                section_path: "Intro",
                text: "match",
                score: 0.5,
              },
            ],
          },
        })
      )
      .mockRejectedValueOnce(new Error("embed socket died"));
    const client = new PaperForgeClient({
      transport: {
        execute: vi.fn(),
        stream: vi.fn() as unknown as Transport["stream"],
        rpc,
      },
    });
    const hits = await client.retrieve("transformer", { limit: 5 });
    expect(hits).toHaveLength(1);
    const metaAfter = client.getLastRetrievalMeta();
    expect(metaAfter?.degraded).toBe(true);
    expect(metaAfter?.crosslingualRetrieval).toBe(false);
    expect(metaAfter?.degradedReason).toBe("fts_fallback");

    await expect(client.nativeEmbedSearch("transformer")).rejects.toThrow(
      "embed socket died"
    );

    // GAP-ANNO-14b: EN & ZH L3 mappings
    setLanguage({} as never, "en");
    expect(formatHumanError("lock_timeout acquiring .write.lock")).toContain(
      "lock timeout"
    );
    expect(formatHumanError("no version manifest for KEY1")).toContain(
      "Version backup"
    );
    expect(formatHumanError("memory_revision_conflict")).toContain(
      "memory card"
    );
    expect(formatHumanError("annotation_not_found")).toContain("Annotation");

    setLanguage({} as never, "zh");
    expect(formatHumanError("lock_timeout acquiring .write.lock")).toContain(
      "写入锁超时"
    );
    expect(formatHumanError("no version manifest for KEY1")).toContain(
      "历史版本备份"
    );
    expect(formatHumanError("memory_revision_conflict")).toContain("记忆卡");
    expect(formatHumanError("annotation_not_found")).toContain("批注");
  });
});
