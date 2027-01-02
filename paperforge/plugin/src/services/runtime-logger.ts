/**
 * RuntimeLogger — Privacy-safe, rotating JSONL logger for the PaperForge plugin.
 *
 * Keeps a bounded in-memory ring buffer for instant diagnostics panels and
 * persists redacted JSONL lines to `<vaultPath>/.paperforge/logs/plugin.jsonl`
 * (rotating to `plugin.jsonl.1` when `maxBytes` is exceeded).
 */

import type * as FsType from "fs";
import type * as PathType from "path";

function loadNodeModule<T>(moduleName: string): T | null {
  try {
    // Dynamic lookup with a runtime variable prevents browser esbuild bundles
    // from failing on Node-only builtins while preserving full disk logging
    // inside Node / Electron / Vitest.
    const req = (
      globalThis as unknown as {
        require?: (id: string) => unknown;
      }
    ).require;
    if (typeof req === "function") {
      return req(moduleName) as T;
    }
    if (typeof require === "function") {
      return require(moduleName) as T;
    }
  } catch {
    // Running inside a bare browser environment without Node builtins.
  }
  return null;
}

function getNodeFs(): typeof FsType | null {
  return loadNodeModule<typeof FsType>("fs");
}

function getNodePath(): typeof PathType | null {
  return loadNodeModule<typeof PathType>("path");
}

export type RuntimeLogLevel = "debug" | "info" | "warn" | "error";

export interface RuntimeLogEntry {
  ts: string;
  ts_ms: number;
  level: RuntimeLogLevel;
  component: string;
  event: string;
  req_id?: string;
  duration_ms?: number;
  code?: string;
  message: string;
  meta?: Record<string, unknown>;
}

const LEVEL_RANK: Record<RuntimeLogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 500;
const MAX_PROSE_CHARS = 120;
const MAX_MESSAGE_CHARS = 1000;

const SENSITIVE_KEY_RE =
  /(?:token|api_?key|secret|passw(?:or)?d|cookie|authorization|ticket|proxy_?auth|x[-_]feedback[-_]key|(?:^|[_-])key$)/i;

const PROSE_KEY_RE = /(?:^|[_-])(?:body|content|prose|markdown|text|note)$/i;

/**
 * Redact tokens, API keys, secrets, cookies, WebVPN tickets, emails, and home
 * directory usernames from arbitrary diagnostic text.
 */
export function redactSensitiveText(input: string): string {
  if (input === null || input === undefined) return "";
  let out = String(input);
  if (!out) return "";

  // Bearer authorization headers / values
  out = out.replace(/\b(Bearer)\s+[A-Za-z0-9._\-+=/~]{4,}/gi, "$1 <REDACTED>");

  // URL embedded credentials (e.g. proxy URLs `http://user:pass@host:port`)
  out = out.replace(
    /\b((?:https?|socks5h?|ftp):\/\/)[^\s/@"'`]+@/gi,
    "$1<REDACTED>@"
  );

  // Known token prefixes (OpenAI / Anthropic / Google / GitHub)
  out = out.replace(
    /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{8,}\b/g,
    "<REDACTED_KEY>"
  );
  out = out.replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, "<REDACTED_KEY>");
  out = out.replace(
    /\b(?:ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|gho_[A-Za-z0-9]{16,}|ghs_[A-Za-z0-9]{16,}|ghu_[A-Za-z0-9]{16,})\b/g,
    "<REDACTED_TOKEN>"
  );

  // WebVPN / session cookies
  out = out.replace(
    /\b(wengine_vpn_ticket[A-Za-z0-9_.-]*|JSESSIONID|PHPSESSID|SESSION)\s*=\s*[^\s;"'&,]+/gi,
    "$1=<REDACTED>"
  );

  // Key=value query parameters / inline credentials
  out = out.replace(
    /\b(token|api_key|apikey|password|passwd|cookie|authorization|secret|x-feedback-key)\s*=\s*("[^"]*"|'[^']*'|[^\s;&"',}]+)/gi,
    "$1=<REDACTED>"
  );

  // Header-style credentials (e.g. `Authorization: ...`, `X-Feedback-Key: ...`)
  out = out.replace(
    /\b(authorization|x-feedback-key|set-cookie|cookie|api[-_]?key)\s*:\s*([^\r\n;"]+)/gi,
    (_m, name: string, val: string) => {
      const trimmed = val.trim();
      if (/^Bearer\s+<REDACTED>$/i.test(trimmed) || trimmed === "<REDACTED>") {
        return `${name}: ${trimmed}`;
      }
      return `${name}: <REDACTED>`;
    }
  );

  // Email addresses
  out = out.replace(
    /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    "<REDACTED_EMAIL>"
  );

  // Home user paths (JSON-escaped Windows, Windows backslash, Windows forward slash, macOS, Linux)
  out = out.replace(
    /[A-Za-z]:\\\\Users\\\\[^\\/\r\n"'`]+\\\\/gi,
    "<USER_HOME>\\\\"
  );
  out = out.replace(
    /[A-Za-z]:\\\\Users\\\\[^\\/\r\n"'`]+(?=$|[\s"'`,;)\]])/gi,
    "<USER_HOME>"
  );
  out = out.replace(/[A-Za-z]:\\Users\\[^\\/\r\n"'`]+\\/gi, "<USER_HOME>\\");
  out = out.replace(
    /[A-Za-z]:\\Users\\[^\\/\r\n"'`]+(?=$|[\s"'`,;)\]])/gi,
    "<USER_HOME>"
  );
  out = out.replace(/[A-Za-z]:\/Users\/[^\\/\r\n"'`]+\//gi, "<USER_HOME>/");
  out = out.replace(
    /[A-Za-z]:\/Users\/[^\\/\r\n"'`]+(?=$|[\s"'`,;)\]])/gi,
    "<USER_HOME>"
  );
  out = out.replace(/\/Users\/[^/\r\n"'`]+\//g, "<USER_HOME>/");
  out = out.replace(/\/Users\/[^/\r\n"'`]+(?=$|[\s"'`,;)\]])/g, "<USER_HOME>");
  out = out.replace(/\/home\/[^/\r\n"'`]+\//g, "<USER_HOME>/");
  out = out.replace(/\/home\/[^/\r\n"'`]+(?=$|[\s"'`,;)\]])/g, "<USER_HOME>");

  // Redact explicit long prose lines (e.g. `Prose: ...`, `Note: ...`, `正文: ...`)
  out = out.replace(
    /(^|\r?\n)((?:prose|note|body|content|markdown|正文|笔记正文)\s*[:：]\s*)([^\r\n]{120,})/gi,
    (_m, lead: string, prefix: string, val: string) =>
      `${lead}${prefix}<REDACTED_PROSE ${val.length} chars>`
  );

  // Redact long JSON string values under prose-like keys inside serialized log lines
  out = out.replace(
    /("(?:body|content|prose|markdown|text|note)"\s*:\s*")((?:\\.|[^"\\]){120,})(")/gi,
    (_m, open: string, val: string, close: string) =>
      `${open}<REDACTED_PROSE ${val.length} chars>${close}`
  );

  return out;
}

function redactObjectInternal(
  value: unknown,
  seen: WeakSet<object>,
  currentKey?: string
): unknown {
  if (value === null || value === undefined) return value;

  if (typeof value === "string") {
    if (
      currentKey &&
      PROSE_KEY_RE.test(currentKey) &&
      value.length > MAX_PROSE_CHARS
    ) {
      return `<REDACTED_PROSE ${value.length} chars>`;
    }
    return redactSensitiveText(value);
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  if (typeof value === "function" || typeof value === "symbol") {
    return undefined;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "" : value.toISOString();
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSensitiveText(value.message),
    };
  }

  if (typeof value !== "object") {
    return String(value);
  }

  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactObjectInternal(item, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = v === null || v === undefined || v === "" ? v : "<REDACTED>";
      continue;
    }
    out[k] = redactObjectInternal(v, seen, k);
  }
  return out;
}

/**
 * Recursively redact sensitive keys and string values across objects/arrays.
 * Also truncates long prose/body/content/markdown/text strings (> 300 chars).
 */
export function redactSensitiveObject<T>(value: T): T {
  return redactObjectInternal(value, new WeakSet<object>()) as T;
}

export interface RuntimeLoggerConfig {
  vaultPath?: string | null;
  maxBytes?: number;
  maxEntries?: number;
  /** Install bounded global `error` / `unhandledrejection` breadcrumb listeners when `window` is present (default true when `vaultPath` is configured). */
  captureGlobalErrors?: boolean;
}

export interface GlobalErrorTargetLike {
  addEventListener: (type: string, listener: (ev: Event) => void) => void;
  removeEventListener: (type: string, listener: (ev: Event) => void) => void;
}

export interface GlobalErrorCaptureOptions {
  target?: GlobalErrorTargetLike | null;
  /** Maximum global error breadcrumbs accepted per 60-second window (default 30). */
  maxPerMinute?: number;
  /** Maximum global error breadcrumbs accepted per logger lifecycle (default 100). */
  maxTotal?: number;
}

export interface RuntimeLogExtra {
  req_id?: string;
  duration_ms?: number;
  code?: string;
  meta?: Record<string, unknown>;
}

export interface RuntimeLogTailOptions {
  limit?: number;
  level?: RuntimeLogLevel;
  component?: string;
  req_id?: string;
}

export class RuntimeLogger {
  private _vaultPath: string | null = null;
  private _maxBytes = DEFAULT_MAX_BYTES;
  private _maxEntries = DEFAULT_MAX_ENTRIES;
  private _ring: RuntimeLogEntry[] = [];
  private _pendingLines: string[] = [];
  private _flushTimer: ReturnType<typeof setTimeout> | null = null;
  private _flushPromise: Promise<void> | null = null;
  private _globalErrorCleanup: (() => void) | null = null;
  private _globalErrorTarget: GlobalErrorTargetLike | null = null;

  configure(opts: RuntimeLoggerConfig): void {
    if (opts.vaultPath !== undefined) {
      const trimmed =
        typeof opts.vaultPath === "string" ? opts.vaultPath.trim() : "";
      this._vaultPath = trimmed || null;
    }
    if (
      typeof opts.maxBytes === "number" &&
      Number.isFinite(opts.maxBytes) &&
      opts.maxBytes > 0
    ) {
      this._maxBytes = Math.floor(opts.maxBytes);
    }
    if (
      typeof opts.maxEntries === "number" &&
      Number.isFinite(opts.maxEntries) &&
      opts.maxEntries > 0
    ) {
      this._maxEntries = Math.floor(opts.maxEntries);
      if (this._ring.length > this._maxEntries) {
        this._ring = this._ring.slice(this._ring.length - this._maxEntries);
      }
    }
    if (opts.captureGlobalErrors === false) {
      this.uninstallGlobalErrorCapture();
    } else if (
      (opts.captureGlobalErrors === true || this._vaultPath !== null) &&
      !this._globalErrorCleanup &&
      typeof window !== "undefined"
    ) {
      this.installGlobalErrorCapture();
    }
  }

  /**
   * Install bounded, redacted `window` `error` and `unhandledrejection`
   * breadcrumb listeners. Idempotent for the same target; returns a disposer.
   */
  installGlobalErrorCapture(opts?: GlobalErrorCaptureOptions): () => void {
    const target: GlobalErrorTargetLike | null =
      opts?.target !== undefined
        ? opts.target
        : typeof window !== "undefined" &&
            typeof window.addEventListener === "function" &&
            typeof window.removeEventListener === "function"
          ? window
          : null;
    if (!target) return () => {};
    if (this._globalErrorCleanup && this._globalErrorTarget === target) {
      return this._globalErrorCleanup;
    }
    this.uninstallGlobalErrorCapture();

    const maxPerMinute =
      typeof opts?.maxPerMinute === "number" && opts.maxPerMinute > 0
        ? Math.floor(opts.maxPerMinute)
        : 30;
    const maxTotal =
      typeof opts?.maxTotal === "number" && opts.maxTotal > 0
        ? Math.floor(opts.maxTotal)
        : 100;
    let totalCaptured = 0;
    const recentTimestamps: number[] = [];

    const allowCapture = (): boolean => {
      if (totalCaptured >= maxTotal) return false;
      const now = Date.now();
      const cutoff = now - 60_000;
      while (recentTimestamps.length > 0 && recentTimestamps[0] < cutoff) {
        recentTimestamps.shift();
      }
      if (recentTimestamps.length >= maxPerMinute) return false;
      recentTimestamps.push(now);
      totalCaptured += 1;
      return true;
    };

    const compactStack = (rawStack: unknown): string | undefined => {
      if (typeof rawStack !== "string" || !rawStack.trim()) return undefined;
      const topLines = rawStack
        .split(/\r?\n/)
        .slice(0, 4)
        .map((l) => l.trim())
        .filter(Boolean)
        .join(" | ");
      return topLines ? redactSensitiveText(topLines).slice(0, 320) : undefined;
    };

    const onWindowError = (ev: Event): void => {
      if (!allowCapture()) return;
      const errEv = ev as ErrorEvent;
      const errObj = errEv?.error;
      const rawMsg =
        typeof errEv?.message === "string" && errEv.message.trim()
          ? errEv.message
          : errObj instanceof Error
            ? errObj.message
            : "Unhandled window error";
      const safeMsg = redactSensitiveText(rawMsg).slice(0, 240);
      const meta: Record<string, unknown> = {};
      if (typeof errEv?.filename === "string" && errEv.filename.trim()) {
        meta.source = redactSensitiveText(errEv.filename).slice(0, 160);
      }
      if (typeof errEv?.lineno === "number" && Number.isFinite(errEv.lineno)) {
        meta.lineno = errEv.lineno;
      }
      if (typeof errEv?.colno === "number" && Number.isFinite(errEv.colno)) {
        meta.colno = errEv.colno;
      }
      const stack =
        errObj instanceof Error ? compactStack(errObj.stack) : undefined;
      if (stack) meta.stack = stack;
      this.error("window", "unhandled_error", safeMsg, {
        code: "WINDOW_ERROR",
        meta: Object.keys(meta).length > 0 ? meta : undefined,
      });
    };

    const onUnhandledRejection = (ev: Event): void => {
      if (!allowCapture()) return;
      const rejEv = ev as PromiseRejectionEvent;
      const reason = rejEv?.reason;
      let rawMsg = "Unhandled promise rejection";
      let stack: string | undefined;
      let code = "UNHANDLED_REJECTION";
      if (reason instanceof Error) {
        rawMsg = reason.message || reason.name || rawMsg;
        stack = compactStack(reason.stack);
        if (reason.name && reason.name !== "Error") {
          code = reason.name.toUpperCase().slice(0, 64);
        }
      } else if (typeof reason === "string") {
        rawMsg = reason;
      } else if (reason && typeof reason === "object") {
        const rec = reason as Record<string, unknown>;
        if (typeof rec.code === "string" && rec.code.trim()) {
          code = redactSensitiveText(rec.code).slice(0, 64);
        }
        if (typeof rec.message === "string" && rec.message.trim()) {
          rawMsg = rec.message;
        }
      }
      const safeMsg = redactSensitiveText(rawMsg).slice(0, 240);
      this.error("window", "unhandled_rejection", safeMsg, {
        code,
        meta: stack ? { stack } : undefined,
      });
    };

    target.addEventListener("error", onWindowError);
    target.addEventListener("unhandledrejection", onUnhandledRejection);

    const cleanup = () => {
      try {
        target.removeEventListener("error", onWindowError);
      } catch {
        // ignore teardown failures
      }
      try {
        target.removeEventListener("unhandledrejection", onUnhandledRejection);
      } catch {
        // ignore teardown failures
      }
      if (this._globalErrorCleanup === cleanup) {
        this._globalErrorCleanup = null;
        this._globalErrorTarget = null;
      }
    };

    this._globalErrorCleanup = cleanup;
    this._globalErrorTarget = target;
    return cleanup;
  }

  /** Remove any installed global error / unhandledrejection listeners. */
  uninstallGlobalErrorCapture(): void {
    const cleanup = this._globalErrorCleanup;
    this._globalErrorCleanup = null;
    this._globalErrorTarget = null;
    if (cleanup) cleanup();
  }

  getLogPath(): string | null {
    if (!this._vaultPath) return null;
    try {
      const nodePath = getNodePath();
      if (nodePath) {
        return nodePath.join(
          this._vaultPath,
          ".paperforge",
          "logs",
          "plugin.jsonl"
        );
      }
      const sep = this._vaultPath.includes("\\") ? "\\" : "/";
      const base = this._vaultPath.replace(/[\\/]+$/, "");
      return `${base}${sep}.paperforge${sep}logs${sep}plugin.jsonl`;
    } catch {
      return null;
    }
  }

  log(
    level: RuntimeLogLevel,
    component: string,
    event: string,
    message: string,
    extra?: RuntimeLogExtra
  ): void {
    const now = Date.now();
    const safeMsg = redactSensitiveText(message).slice(0, MAX_MESSAGE_CHARS);
    const entry: RuntimeLogEntry = {
      ts: new Date(now).toISOString(),
      ts_ms: now,
      level,
      component: String(component || "plugin").slice(0, 64),
      event: String(event || "event").slice(0, 96),
      message: safeMsg,
    };

    if (extra?.req_id) {
      entry.req_id = String(extra.req_id).slice(0, 128);
    }
    if (
      typeof extra?.duration_ms === "number" &&
      Number.isFinite(extra.duration_ms)
    ) {
      entry.duration_ms = Math.max(0, Math.round(extra.duration_ms));
    }
    if (extra?.code) {
      entry.code = redactSensitiveText(String(extra.code)).slice(0, 96);
    }
    if (extra?.meta && typeof extra.meta === "object") {
      entry.meta = redactSensitiveObject(extra.meta);
    }

    this._ring.push(entry);
    if (this._ring.length > this._maxEntries) {
      this._ring.splice(0, this._ring.length - this._maxEntries);
    }

    if (this._vaultPath) {
      try {
        this._pendingLines.push(`${JSON.stringify(entry)}\n`);
        this._scheduleFlush();
      } catch {
        // Ignore serialization failures in degraded environments
      }
    }
  }

  debug(
    component: string,
    event: string,
    message: string,
    extra?: RuntimeLogExtra
  ): void {
    this.log("debug", component, event, message, extra);
  }

  info(
    component: string,
    event: string,
    message: string,
    extra?: RuntimeLogExtra
  ): void {
    this.log("info", component, event, message, extra);
  }

  warn(
    component: string,
    event: string,
    message: string,
    extra?: RuntimeLogExtra
  ): void {
    this.log("warn", component, event, message, extra);
  }

  error(
    component: string,
    event: string,
    message: string,
    extra?: RuntimeLogExtra
  ): void {
    this.log("error", component, event, message, extra);
  }

  tail(opts?: RuntimeLogTailOptions): RuntimeLogEntry[] {
    const minRank = opts?.level ? (LEVEL_RANK[opts.level] ?? 0) : 0;
    const compFilter = opts?.component
      ? opts.component.trim().toLowerCase()
      : "";
    const reqFilter = opts?.req_id ? opts.req_id.trim() : "";

    const matched: RuntimeLogEntry[] = [];
    for (let i = 0; i < this._ring.length; i++) {
      const e = this._ring[i];
      if (minRank > 0 && LEVEL_RANK[e.level] < minRank) continue;
      if (compFilter && e.component.toLowerCase() !== compFilter) continue;
      if (reqFilter && e.req_id !== reqFilter) continue;
      matched.push({ ...e });
    }

    if (typeof opts?.limit === "number" && opts.limit >= 0) {
      const lim = Math.floor(opts.limit);
      return lim === 0 ? [] : matched.slice(Math.max(0, matched.length - lim));
    }
    return matched;
  }

  recentErrors(limit = 20): RuntimeLogEntry[] {
    return this.tail({ level: "error", limit });
  }

  formatAsText(opts?: { limit?: number }): string {
    const entries = this.tail({ limit: opts?.limit });
    const lines = entries.map((e) => {
      const parts: string[] = [
        `[${e.ts}]`,
        `[${e.level.toUpperCase()}]`,
        `[${e.component}]`,
        e.event,
      ];
      const details: string[] = [];
      if (e.req_id) details.push(`req=${e.req_id}`);
      if (typeof e.duration_ms === "number") details.push(`${e.duration_ms}ms`);
      if (e.code) details.push(`code=${e.code}`);
      const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
      let line = `${parts.join(" ")}${suffix}: ${e.message}`;
      if (e.meta && Object.keys(e.meta).length > 0) {
        try {
          line += ` ${JSON.stringify(e.meta)}`;
        } catch {
          // Skip unserializable meta
        }
      }
      return line;
    });
    return redactSensitiveText(lines.join("\n"));
  }

  async flush(): Promise<void> {
    if (this._flushTimer !== null) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    await this._flushAsync();
  }

  clear(): void {
    if (this._flushTimer !== null) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    this._ring = [];
    this._pendingLines = [];
  }

  private _scheduleFlush(): void {
    if (this._flushTimer !== null) return;
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      void this._flushAsync();
    }, 10);
    if (
      typeof this._flushTimer === "object" &&
      this._flushTimer !== null &&
      typeof (this._flushTimer as { unref?: () => void }).unref === "function"
    ) {
      (this._flushTimer as { unref: () => void }).unref();
    }
  }

  private _flushAsync(): Promise<void> {
    if (this._flushPromise) {
      return this._flushPromise.then(() => {
        if (this._pendingLines.length > 0) {
          return this._flushAsync();
        }
      });
    }
    const task = this._drainAsync().finally(() => {
      if (this._flushPromise === task) {
        this._flushPromise = null;
      }
    });
    this._flushPromise = task;
    return task;
  }

  private async _drainAsync(): Promise<void> {
    const fs = getNodeFs();
    const nodePath = getNodePath();
    if (!fs || !nodePath) {
      this._pendingLines = [];
      return;
    }

    const fsp = fs.promises;
    if (!fsp) {
      this._flushSyncFallback(fs, nodePath);
      return;
    }

    while (this._pendingLines.length > 0) {
      const logPath = this.getLogPath();
      if (!logPath) {
        this._pendingLines = [];
        return;
      }
      const lines = this._pendingLines.splice(0, this._pendingLines.length);
      try {
        const dir = nodePath.dirname(logPath);
        await fsp.mkdir(dir, { recursive: true });
        const backupPath = `${logPath}.1`;

        let currentSize = 0;
        try {
          currentSize = (await fsp.stat(logPath)).size;
        } catch {
          currentSize = 0;
        }

        let batch = "";
        let batchBytes = 0;

        const writeBatch = async () => {
          if (!batch) return;
          await fsp.appendFile(logPath, batch, "utf-8");
          currentSize += batchBytes;
          batch = "";
          batchBytes = 0;
        };

        const rotate = async () => {
          try {
            await fsp.unlink(backupPath);
          } catch {
            // Best-effort cleanup of old rotated file
          }
          try {
            await fsp.rename(logPath, backupPath);
          } catch {
            // Best-effort rotation
          }
          currentSize = 0;
        };

        for (const line of lines) {
          const lineBytes = Buffer.byteLength(line, "utf-8");
          if (
            currentSize + batchBytes > 0 &&
            currentSize + batchBytes + lineBytes > this._maxBytes
          ) {
            await writeBatch();
            await rotate();
          }
          batch += line;
          batchBytes += lineBytes;
        }
        await writeBatch();
      } catch {
        // Safely ignore filesystem errors in browser/mocked environments
      }
    }
  }

  private _flushSyncFallback(
    fs: typeof FsType,
    nodePath: typeof PathType
  ): void {
    const logPath = this.getLogPath();
    if (!logPath || this._pendingLines.length === 0) {
      if (!logPath) this._pendingLines = [];
      return;
    }

    const lines = this._pendingLines.splice(0, this._pendingLines.length);
    try {
      const dir = nodePath.dirname(logPath);
      fs.mkdirSync(dir, { recursive: true });
      const backupPath = `${logPath}.1`;

      let currentSize = 0;
      try {
        currentSize = fs.statSync(logPath).size;
      } catch {
        currentSize = 0;
      }

      let batch = "";
      let batchBytes = 0;

      const writeBatch = () => {
        if (!batch) return;
        fs.appendFileSync(logPath, batch, "utf-8");
        currentSize += batchBytes;
        batch = "";
        batchBytes = 0;
      };

      const rotate = () => {
        try {
          if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
        } catch {
          // Best-effort cleanup
        }
        try {
          if (fs.existsSync(logPath)) fs.renameSync(logPath, backupPath);
        } catch {
          // Best-effort rotation
        }
        currentSize = 0;
      };

      for (const line of lines) {
        const lineBytes = Buffer.byteLength(line, "utf-8");
        if (
          currentSize + batchBytes > 0 &&
          currentSize + batchBytes + lineBytes > this._maxBytes
        ) {
          writeBatch();
          rotate();
        }
        batch += line;
        batchBytes += lineBytes;
      }
      writeBatch();
    } catch {
      // Safely ignore filesystem errors in browser/mocked environments
    }
  }
}

export const runtimeLogger = new RuntimeLogger();
