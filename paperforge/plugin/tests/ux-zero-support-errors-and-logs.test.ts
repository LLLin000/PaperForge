import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as zlib from "zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PaperForgeClient } from "../src/client/paperforge-client";
import type { Transport } from "../src/client/transport";
import {
  buildDiagnosticsBundle,
  buildDiagnosticsZip,
  collectRedactedEnvironmentSummary,
} from "../src/services/diagnostics-bundle";
import {
  type ActionableErrorId,
  formatHumanError,
  resolveActionableError,
  sanitizeApiKeyInput,
} from "../src/services/feedback";
import { importOfflineDaemonBinary } from "../src/services/native-daemon";
import {
  redactSensitiveObject,
  redactSensitiveText,
  RuntimeLogger,
  runtimeLogger,
} from "../src/services/runtime-logger";

/** Minimal ZIP parser to verify headers, filenames, and deflated payloads. */
function parseZipEntries(zipBytes: Uint8Array): Map<string, Buffer> {
  const buf = Buffer.from(
    zipBytes.buffer,
    zipBytes.byteOffset,
    zipBytes.byteLength
  );
  // Local header magic PK\x03\x04
  expect(buf.readUInt32LE(0)).toBe(0x04034b50);

  // Locate EOCD PK\x05\x06 from end
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  expect(eocdOffset).toBeGreaterThanOrEqual(0);

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries = new Map<string, Buffer>();

  let ptr = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    expect(buf.readUInt32LE(ptr)).toBe(0x02014b50); // PK\x01\x02
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOffset = buf.readUInt32LE(ptr + 42);
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf-8");

    expect(buf.readUInt32LE(localOffset)).toBe(0x04034b50);
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const rawPayload = buf.subarray(dataStart, dataStart + compSize);
    const data =
      method === 8 ? zlib.inflateRawSync(rawPayload) : Buffer.from(rawPayload);
    entries.set(name, data);

    ptr += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

describe("runtime-logger redaction and rotation", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-log-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts tokens, cookies, emails, and user home paths", () => {
    const raw = [
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456",
      "openai=sk-proj-1234567890abcdef123456",
      "google=AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz",
      "gh1=ghp_1234567890abcdefghij123456",
      "gh2=github_pat_1234567890abcdefghij1234567890",
      "url=https://example.test/?token=abc123&api_key=xyz789&apikey=k999&password=pw1&passwd=pw2&secret=s1&x-feedback-key=fk1&cookie=c1&authorization=a1",
      "Cookie: wengine_vpn_ticketwebvpn_2026=TICKET987654; JSESSIONID=JSESS12345; SESSION=SESS67890",
      "contact alice.researcher@university.edu",
      "win=C:\\Users\\Alice\\vault\\paper.pdf",
      "mac=/Users/bob/Documents/paper.pdf",
      "linux=/home/carol/notes/paper.md",
    ].join("\n");

    const safe = redactSensitiveText(raw);
    expect(safe).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(safe).not.toContain("sk-proj-1234567890");
    expect(safe).not.toContain("AIzaSyAbCdEf");
    expect(safe).not.toContain("ghp_1234567890");
    expect(safe).not.toContain("github_pat_1234567890");
    expect(safe).not.toContain("abc123");
    expect(safe).not.toContain("xyz789");
    expect(safe).not.toContain("k999");
    expect(safe).not.toContain("pw1");
    expect(safe).not.toContain("pw2");
    expect(safe).not.toContain("fk1");
    expect(safe).not.toContain("TICKET987654");
    expect(safe).not.toContain("JSESS12345");
    expect(safe).not.toContain("SESS67890");
    expect(safe).not.toContain("alice.researcher@university.edu");
    expect(safe).not.toContain("C:\\Users\\Alice\\");
    expect(safe).not.toContain("/Users/bob/");
    expect(safe).not.toContain("/home/carol/");
    expect(safe).toContain("<USER_HOME>\\");
    expect(safe).toContain("<USER_HOME>/");
    expect(safe).toContain("<REDACTED_EMAIL>");
  });

  it("deeply redacts sensitive object keys and truncates long prose fields", () => {
    const longProse = "A".repeat(450);
    const input: Record<string, unknown> = {
      token: "tok-123",
      api_key: "ak-123",
      apikey: "ak-456",
      secret: "sec-123",
      password: "pass-123",
      cookie: "ck-123",
      authorization: "Bearer secret",
      ticket: "tkt-123",
      proxy_auth: "Basic abc",
      key: "raw-key-123",
      body: longProse,
      note_content: longProse,
      prose: longProse,
      markdown: longProse,
      paper_text: longProse,
      safe_count: 42,
      nested: {
        email: "alice@example.org",
        err: new Error("failed with sk-1234567890abcdef123456"),
      },
    };
    input.self = input;

    const out = redactSensitiveObject(input) as Record<string, unknown>;
    for (const k of [
      "token",
      "api_key",
      "apikey",
      "secret",
      "password",
      "cookie",
      "authorization",
      "ticket",
      "proxy_auth",
      "key",
    ]) {
      expect(out[k]).toBe("<REDACTED>");
    }
    for (const k of [
      "body",
      "note_content",
      "prose",
      "markdown",
      "paper_text",
    ]) {
      expect(String(out[k]).length).toBeLessThan(360);
      expect(String(out[k])).toContain("<REDACTED_PROSE 450 chars>");
    }
    expect(out.safe_count).toBe(42);
    expect(out.self).toBe("[Circular]");
    const nested = out.nested as Record<string, unknown>;
    expect(nested.email).toBe("<REDACTED_EMAIL>");
    expect(JSON.stringify(nested.err)).not.toContain("sk-1234567890");
  });

  it("supports ring buffer cap, filtering, and rotating JSONL persistence", async () => {
    const dir = makeTempDir();
    const logger = new RuntimeLogger();
    logger.configure({ vaultPath: dir, maxBytes: 420, maxEntries: 5 });

    logger.debug("rpc", "start", "msg 1", { req_id: "r1" });
    logger.info("rpc", "ok", "msg 2", { req_id: "r1", duration_ms: 12 });
    logger.warn("ocr", "slow", "msg 3", { req_id: "r2", code: "SLOW" });
    logger.error("ocr", "fail", "sk-1234567890abcdef123456", {
      req_id: "r2",
      code: "OCR_FAIL",
      meta: { api_key: "secret-key", body: "X".repeat(400) },
    });
    logger.info("fetch", "done", "msg 5", { req_id: "r3" });
    logger.error("fetch", "boom", "msg 6", { req_id: "r4", code: "BOOM" });

    // Ring buffer capped at 5 (msg 1 dropped)
    expect(logger.tail().length).toBe(5);
    expect(logger.tail({ component: "ocr" }).length).toBe(2);
    expect(logger.tail({ req_id: "r2" }).length).toBe(2);
    expect(logger.tail({ level: "error" }).length).toBe(2);
    expect(logger.recentErrors(1).length).toBe(1);
    expect(logger.recentErrors(1)[0].code).toBe("BOOM");

    const text = logger.formatAsText();
    expect(text).not.toContain("sk-1234567890");
    expect(text).not.toContain("secret-key");
    expect(text).toContain("<REDACTED_PROSE 400 chars>");

    await logger.flush();
    const logPath = logger.getLogPath();
    expect(logPath).toBeTruthy();
    expect(fs.existsSync(logPath!)).toBe(true);
    expect(fs.existsSync(`${logPath!}.1`)).toBe(true);

    const diskContent =
      fs.readFileSync(`${logPath!}.1`, "utf-8") +
      fs.readFileSync(logPath!, "utf-8");
    expect(diskContent).not.toContain("sk-1234567890");
    expect(diskContent).not.toContain("secret-key");
    expect(diskContent).toContain("BOOM");
  });
});

describe("diagnostics-bundle", () => {
  it("creates a valid redacted ZIP archive with optional screenshot", () => {
    const rawZip = buildDiagnosticsZip([
      { name: "hello.txt", data: Buffer.from("hello world", "utf-8") },
      { name: "中文说明.txt", data: Buffer.from("测试内容", "utf-8") },
    ]);
    const parsedRaw = parseZipEntries(rawZip);
    expect(parsedRaw.get("hello.txt")?.toString("utf-8")).toBe("hello world");
    expect(parsedRaw.get("中文说明.txt")?.toString("utf-8")).toBe("测试内容");

    const summary = collectRedactedEnvironmentSummary({
      pluginVersion: "2.1.14",
      daemonVersion: "2.1.14",
      obsidianVersion: "1.12.0",
      ocrConfigured: true,
      ocrEngine: "PaddleOCR",
      fetchMode: "webvpn",
      vaultNoteCount: 120,
      hasErrors: true,
    });
    summary.api_key = "sk-1234567890abcdef123456";
    summary.note_body = "P".repeat(400);

    const screenshot = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const result = buildDiagnosticsBundle({
      reportMarkdown:
        "Report from alice@university.edu at C:\\Users\\Alice\\vault using sk-1234567890abcdef123456",
      summaryJson: summary,
      logsText:
        "Cookie: wengine_vpn_ticketfoo=SECRET999; Bearer mysecretbearertoken123",
      screenshotBytes: screenshot,
      screenshotExt: "png",
    });

    expect(result.filename).toMatch(
      /^paperforge-diagnostics-\d{8}-\d{6}\.zip$/
    );
    expect(result.fileNames).toEqual([
      "report.md",
      "summary.json",
      "logs.txt",
      "screenshot.png",
    ]);
    expect(result.totalBytes).toBe(result.zipBytes.byteLength);

    const entries = parseZipEntries(result.zipBytes);
    const report = entries.get("report.md")!.toString("utf-8");
    const summaryText = entries.get("summary.json")!.toString("utf-8");
    const logs = entries.get("logs.txt")!.toString("utf-8");

    expect(report).not.toContain("alice@university.edu");
    expect(report).not.toContain("C:\\Users\\Alice\\");
    expect(report).not.toContain("sk-1234567890");
    expect(summaryText).not.toContain("sk-1234567890");
    expect(summaryText).toContain("<REDACTED_PROSE 400 chars>");
    expect(logs).not.toContain("SECRET999");
    expect(logs).not.toContain("mysecretbearertoken123");
    expect(Array.from(entries.get("screenshot.png")!)).toEqual(
      Array.from(screenshot)
    );
    expect(result.previewMarkdown).not.toContain("sk-1234567890");
    expect(result.previewMarkdown).not.toContain("alice@university.edu");
  });
});

describe("feedback sanitizeApiKeyInput & resolveActionableError", () => {
  it("sanitizes pasted API keys", () => {
    expect(
      sanitizeApiKeyInput('  \u200B"Bearer sk-1234\r\n5678\t"\uFEFF  ')
    ).toBe("sk-12345678");
    expect(sanitizeApiKeyInput("Bearer 'my-token-abc'")).toBe("my-token-abc");
    expect(sanitizeApiKeyInput("  plain_token_01  ")).toBe("plain_token_01");
  });

  it("classifies all 12 actionable error categories with honest Chinese copy", () => {
    const cases: Array<{
      id: ActionableErrorId;
      err: unknown;
      ctx?: { action?: string; engine?: string };
    }> = [
      {
        id: "ocr_token_missing",
        err: new Error("API key not configured"),
        ctx: { action: "ocr", engine: "PaddleOCR" },
      },
      {
        id: "ocr_token_invalid",
        err: { code: "401", message: "invalid token" },
        ctx: { action: "ocr", engine: "MinerU" },
      },
      {
        id: "ocr_quota_exhausted",
        err: new Error("429 quota exceeded"),
        ctx: { action: "ocr", engine: "PaddleOCR" },
      },
      {
        id: "webvpn_expired",
        err: new Error("webvpn session expired 302 login"),
      },
      {
        id: "publisher_antibot",
        err: new Error("Cloudflare Turnstile captcha challenge"),
      },
      {
        id: "fetch_no_entitlement",
        err: new Error("no entitlement / subscription required 402"),
      },
      {
        id: "daemon_missing_or_blocked",
        err: new Error("NO_NATIVE_DAEMON quarantined by Windows Defender"),
      },
      {
        id: "daemon_version_mismatch",
        err: new Error("daemon_version_mismatch expected 2.1.14"),
      },
      {
        id: "network_timeout_or_proxy",
        err: new Error("ETIMEDOUT connecting through SOCKS5 proxy"),
      },
      {
        id: "zotero_not_running",
        err: new Error("zotero_db_unreadable: database is locked"),
      },
      {
        id: "vault_duplicate_or_nested",
        err: new Error("nested vault detected at C:\\Users\\Alice\\v"),
      },
      {
        id: "unknown",
        err: new Error("unexpected flux capacitor hiccup sk-1234567890abcdef"),
      },
    ];

    for (const c of cases) {
      const resolved = resolveActionableError(c.err, c.ctx);
      expect(resolved.id).toBe(c.id);
      expect(resolved.title.length).toBeGreaterThan(2);
      expect(resolved.summary.length).toBeGreaterThan(8);
      expect(resolved.dataSafetyNote).toContain("未受影响");
      expect(resolved.actions.length).toBeGreaterThan(0);
      expect(resolved.rawDetail).not.toContain("sk-1234567890");
      expect(resolved.rawDetail).not.toContain("C:\\Users\\Alice\\");
      expect(resolved.summary).not.toContain("缺 PDF");
      expect(resolved.summary).not.toContain("缺少 PDF");
      expect(resolved.summary).not.toContain("高清 OCR 重解析");
    }

    // OCR categories must accurately describe real engines in plain Chinese
    const ocrMissing = resolveActionableError("ocr_token_missing");
    expect(ocrMissing.summary).toContain("本地离线（免密钥）");
    expect(ocrMissing.summary).not.toContain("native_pdf");
    expect(ocrMissing.summary).toContain("PaddleOCR");
    expect(ocrMissing.summary).toContain("MinerU");

    // Backwards compatibility of formatHumanError
    expect(formatHumanError("API key not configured").length).toBeGreaterThan(
      0
    );
    expect(formatHumanError("database is locked").length).toBeGreaterThan(0);
  });
});

describe("native-daemon importOfflineDaemonBinary", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-daemon-import-"));
    tempDirs.push(dir);
    return dir;
  }

  function currentPlatformMagic(): Buffer {
    if (process.platform === "win32")
      return Buffer.from([0x4d, 0x5a, 0x90, 0x00]);
    if (process.platform === "linux")
      return Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
    return Buffer.from([0xcf, 0xfa, 0xed, 0xfe]);
  }

  function wrongPlatformMagic(): Buffer {
    if (process.platform === "win32")
      return Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
    return Buffer.from([0x4d, 0x5a, 0x90, 0x00]);
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("rejects missing, tiny, non-executable, and wrong-platform files", () => {
    const dir = makeTempDir();
    const destDir = path.join(dir, "dest");

    expect(
      importOfflineDaemonBinary(path.join(dir, "missing.bin"), { destDir }).ok
    ).toBe(false);

    const tinyPath = path.join(dir, "tiny.exe");
    fs.writeFileSync(tinyPath, currentPlatformMagic());
    expect(importOfflineDaemonBinary(tinyPath, { destDir }).ok).toBe(false);

    const textPath = path.join(dir, "not-binary.txt");
    fs.writeFileSync(textPath, Buffer.alloc(1024 * 1024 + 16, 0x41));
    expect(importOfflineDaemonBinary(textPath, { destDir }).ok).toBe(false);

    const wrongPath = path.join(dir, "wrong-platform.bin");
    const wrongBuf = Buffer.alloc(1024 * 1024 + 16, 0);
    wrongPlatformMagic().copy(wrongBuf, 0);
    fs.writeFileSync(wrongPath, wrongBuf);
    const wrongRes = importOfflineDaemonBinary(wrongPath, { destDir });
    expect(wrongRes.ok).toBe(false);
    expect(wrongRes.message).toContain("平台不匹配");
  });

  it("installs valid platform binary >= 1 MB and supports explicit targetName", () => {
    const dir = makeTempDir();
    const destDir = path.join(dir, "bin");
    const validPath = path.join(dir, "valid-daemon");
    const buf = Buffer.alloc(1024 * 1024 + 64, 0);
    currentPlatformMagic().copy(buf, 0);
    fs.writeFileSync(validPath, buf);

    const res = importOfflineDaemonBinary(validPath, { destDir });
    expect(res.ok).toBe(true);
    expect(res.bytes).toBe(buf.length);
    expect(res.installedPath).toBeTruthy();
    expect(fs.existsSync(res.installedPath!)).toBe(true);

    // Explicit targetName allows importing foreign-platform binary for tooling/tests
    const foreignPath = path.join(dir, "foreign-daemon");
    const foreignBuf = Buffer.alloc(1024 * 1024 + 32, 0);
    wrongPlatformMagic().copy(foreignBuf, 0);
    fs.writeFileSync(foreignPath, foreignBuf);
    const overrideRes = importOfflineDaemonBinary(foreignPath, {
      destDir,
      targetName: "custom-daemon.bin",
    });
    expect(overrideRes.ok).toBe(true);
    expect(path.basename(overrideRes.installedPath!)).toBe("custom-daemon.bin");
  });
});

describe("PaperForgeClient RPC logging and zero-support helpers", () => {
  beforeEach(() => {
    runtimeLogger.clear();
  });

  it("logs RPC lifecycle without secrets and exposes logsTail, diagnosticsBundle, fetchDetectUrl, fetchDiagnostics", async () => {
    const rpcSpy = vi.fn(async (payload: Record<string, unknown>) => {
      const op = String(payload.op);
      if (op === "native.fetch.detect_url") {
        return JSON.stringify({
          ok: true,
          data: { matched: true, school_id: "demo" },
        });
      }
      if (op === "native.fetch.diagnostics") {
        return JSON.stringify({
          ok: true,
          data: { available: true, live_verify: payload.live_verify ?? false },
        });
      }
      if (op === "logs.tail") {
        return JSON.stringify({ ok: true, data: { entries: [{ msg: "hi" }] } });
      }
      if (op === "diagnostics.bundle") {
        return JSON.stringify({ ok: true, data: { report: "ok" } });
      }
      return JSON.stringify({
        ok: false,
        error: { code: "BAD_OP", message: "boom sk-1234567890abcdef" },
      });
    });

    const transport: Transport = {
      execute: vi.fn(async () => "{}"),
      stream: vi.fn(),
      rpc: rpcSpy,
    };
    const client = new PaperForgeClient({ transport });

    expect(await client.logsTail({ limit: 10, level: "warn" })).toEqual({
      entries: [{ msg: "hi" }],
    });
    expect(
      await client.diagnosticsBundle({ include_vault_stats: true })
    ).toEqual({
      report: "ok",
    });
    expect(
      await client.fetchDetectUrl("https://vpn.example.edu/paper")
    ).toEqual({
      matched: true,
      school_id: "demo",
    });
    expect(
      await client.fetchDiagnostics({
        live_verify: true,
        probe_url: "https://example.edu",
      })
    ).toEqual({ available: true, live_verify: true });
    expect(await client.nativeFetchDiagnostics()).toEqual({
      available: true,
      live_verify: false,
    });

    const entries = runtimeLogger.tail({ component: "rpc" });
    expect(entries.length).toBeGreaterThanOrEqual(10);
    expect(
      entries.every((e) => typeof e.req_id === "string" && e.req_id.length > 0)
    ).toBe(true);
    expect(
      entries.some(
        (e) => e.event === "finish" && typeof e.duration_ms === "number"
      )
    ).toBe(true);
    expect(JSON.stringify(entries)).not.toContain("sk-1234567890");
  });

  it("logs RPC failures at level error (not warn) so summary has_errors is honest", async () => {
    const transport: Transport = {
      execute: vi.fn(async () => "{}"),
      stream: vi.fn(),
      rpc: vi
        .fn()
        .mockResolvedValueOnce(
          JSON.stringify({
            ok: false,
            error: {
              code: "AUTH_FAIL",
              message: "invalid key sk-1234567890abcdef",
            },
          })
        )
        .mockRejectedValueOnce(new Error("RPC connection dropped")),
    };
    const client = new PaperForgeClient({ transport });

    await client.nativeProviderModels({
      baseUrl: "https://example.test",
      service: "trans",
    });
    expect(await client.nativeFetchDiagnostics()).toBeNull();

    const errs = runtimeLogger.recentErrors(10);
    expect(errs.length).toBe(2);
    expect(
      errs.every((e) => e.level === "error" && e.component === "rpc")
    ).toBe(true);
    expect(JSON.stringify(errs)).not.toContain("1234567890abcdef");
  });

  it("captures bounded redacted global error and unhandledrejection breadcrumbs and removes listeners cleanly", () => {
    const listeners = new Map<string, Set<(ev: Event) => void>>();
    const fakeTarget = {
      addEventListener: (type: string, fn: (ev: Event) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (ev: Event) => void) => {
        listeners.get(type)?.delete(fn);
      },
    };
    const dispatch = (type: string, ev: unknown) => {
      for (const fn of listeners.get(type) ?? []) fn(ev as Event);
    };

    const logger = new RuntimeLogger();
    const dispose = logger.installGlobalErrorCapture({
      target: fakeTarget,
      maxPerMinute: 3,
      maxTotal: 3,
    });

    dispatch("error", {
      message:
        "Boom at C:\\Users\\Alice\\vault\\p.pdf with sk-1234567890abcdef alice@example.edu",
      filename: "C:\\Users\\Alice\\plugin\\main.js",
      lineno: 12,
      colno: 4,
      error: new Error("err token=secret999"),
    });
    dispatch("unhandledrejection", {
      reason: new TypeError(
        "Bearer mysecretbearertoken12345 http://u:p@proxy.local:8080"
      ),
    });
    dispatch("error", { message: "third error" });
    dispatch("error", { message: "fourth error should be dropped by cap" });

    const errs = logger.recentErrors(10);
    expect(errs.length).toBe(3);
    expect(errs[0].component).toBe("window");
    expect(errs[0].event).toBe("unhandled_error");
    expect(errs[1].event).toBe("unhandled_rejection");
    const serialized = JSON.stringify(errs);
    expect(serialized).not.toContain("Alice");
    expect(serialized).not.toContain("1234567890abcdef");
    expect(serialized).not.toContain("alice@example.edu");
    expect(serialized).not.toContain("mysecretbearertoken12345");
    expect(serialized).not.toContain("u:p@proxy.local");
    expect(serialized).not.toContain("fourth error");

    dispose();
    expect(listeners.get("error")?.size ?? 0).toBe(0);
    expect(listeners.get("unhandledrejection")?.size ?? 0).toBe(0);
    dispatch("error", { message: "after dispose" });
    expect(logger.recentErrors(10).length).toBe(3);
  });

  it("redacts JSON-escaped Windows paths, proxy URL credentials, PHPSESSID, and ghu_ tokens", () => {
    const raw =
      'path="C:\\\\Users\\\\Alice\\\\vault\\\\a.pdf" proxy=http://bob:pass123@proxy.corp:8080 PHPSESSID=php999 ghu_1234567890abcdef1234';
    const safe = redactSensitiveText(raw);
    expect(safe).not.toContain("Alice");
    expect(safe).not.toContain("pass123");
    expect(safe).not.toContain("php999");
    expect(safe).not.toContain("ghu_1234567890abcdef1234");
    expect(safe).toContain("<USER_HOME>\\\\");
    expect(safe).toContain("http://<REDACTED>@proxy.corp:8080");
    expect(safe).toContain("PHPSESSID=<REDACTED>");
    expect(safe).toContain("<REDACTED_TOKEN>");
  });
});
