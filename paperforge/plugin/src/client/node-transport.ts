/**
 * NodeProcessTransport — THE single child-process authority for PaperForge.
 *
 * Ticket 07 step 6 item 4: the LongTaskClient streaming/process engine was
 * merged here (`services/long-task-client.ts` tombstoned) so ALL
 * child-process authority lives at the transport root:
 * - Resolves the canonical Python interpreter via ManagedRuntime pointer.
 * - Sanitizes subprocess environment via paperforgeEnrichedEnv().
 * - Submits credentials strictly over stdin (never argv/env).
 * - execute(): single-result mode; stream(): #137 structured-stream mode
 *   with the frozen stateful protocol-fail-closed NDJSON parser.
 * - Cooperative cancellation via stdin `PAPERFORGE_STOP`, grace window,
 *   then hard escalation (Windows `taskkill /T /F`, POSIX process-group
 *   SIGKILL). shell:false everywhere.
 */

import { spawn, type ChildProcess } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  type Transport,
  type ExecuteOptions,
  type StreamOptions,
  type StreamHandle,
  type NdjsonEvent,
  type LongTaskOutcome,
  type DaemonPushEvent,
  AsyncEventQueue,
  RingBuffer,
} from "./transport";
import { stripCredentialEnv } from "../services/secret-storage";
import { resolveNativeDaemonBinary } from "../services/native-daemon";
import {
  buildProxyEnvOverlay,
  getCachedSystemProxy,
  hasExplicitProxyEnv,
} from "../services/system-proxy";

const KNOWN_EVENTS: ReadonlySet<string> = new Set([
  "start",
  "preflight",
  "phase",
  "progress",
  "paper_settled",
  "heartbeat",
  "item_result",
  "result",
  "error",
  "cancelled",
]);
const TERMINAL_EVENTS: ReadonlySet<string> = new Set([
  "result",
  "error",
  "cancelled",
]);

/** Stateful, protocol-fail-closed NDJSON stream parser (#137 §5). */
export class NdjsonStreamParser {
  private _bufferChunks: string[] = [];
  private _terminalSeen = false;
  private _protocolFailure: string | undefined;

  get protocolFailure(): string | undefined {
    return this._protocolFailure;
  }

  get terminalSeen(): boolean {
    return this._terminalSeen;
  }

  private _processLine(line: string, out: NdjsonEvent[]): boolean {
    if (line.length === 0 || !line.trim()) return true;
    let parsed: NdjsonEvent;
    try {
      parsed = JSON.parse(line) as NdjsonEvent;
    } catch {
      this._protocolFailure = `non-JSON stdout line: ${line.slice(0, 80)}`;
      return false;
    }
    if (parsed.schema_version !== 1) {
      this._protocolFailure = `schema_version ${parsed.schema_version} != 1`;
      return false;
    }
    if (typeof parsed.event !== "string" || !KNOWN_EVENTS.has(parsed.event)) {
      this._protocolFailure = `unknown event: ${String(parsed.event)}`;
      return false;
    }
    if (this._terminalSeen) {
      this._protocolFailure = "event after terminal";
      return false;
    }
    if (TERMINAL_EVENTS.has(parsed.event)) {
      this._terminalSeen = true;
    }
    out.push(parsed);
    return true;
  }

  /** Feed a raw chunk; returns the parsed events (empty after failure). */
  feed(chunk: string): NdjsonEvent[] {
    if (this._protocolFailure || chunk.length === 0) return [];
    let nl = chunk.indexOf("\n", 0);
    if (nl < 0) {
      this._bufferChunks.push(chunk);
      return [];
    }

    const out: NdjsonEvent[] = [];
    let firstLine: string;
    if (this._bufferChunks.length === 0) {
      firstLine = chunk.slice(0, nl);
    } else {
      this._bufferChunks.push(chunk.slice(0, nl));
      firstLine = this._bufferChunks.join("");
      this._bufferChunks.length = 0;
    }
    if (!this._processLine(firstLine, out)) return out;

    let offset = nl + 1;
    while (offset < chunk.length) {
      nl = chunk.indexOf("\n", offset);
      if (nl < 0) {
        this._bufferChunks.push(chunk.slice(offset));
        return out;
      }
      if (!this._processLine(chunk.slice(offset, nl), out)) return out;
      offset = nl + 1;
    }
    return out;
  }

  /** EOF without a terminal event is a protocol failure. */
  finishEOF(): void {
    if (!this._protocolFailure && !this._terminalSeen) {
      this._protocolFailure = "EOF without terminal event";
    }
  }
}

export interface LongTaskOptions {
  onEvent: (event: NdjsonEvent) => void;
  env?: Record<string, string | undefined>;
  /** Grace window after the stop token before hard escalation. */
  graceMs?: number;
  /** Close stdin for commands that do not support cooperative stop. */
  closeStdin?: boolean;
  /** Injection seam: the transport passes its own spawnFn through. */
  spawnFn?: typeof spawn;
}

export interface LongTaskHandle {
  /** Cooperative stop: stdin token, then grace, then hard escalation. */
  stop: () => void;
  promise: Promise<LongTaskOutcome>;
}

// Windows taskkill /T also kills detached descendants. After an armed
// cutover, let the native daemon's Job Object reap only its ordinary workers.
const cutoverParents = new WeakSet<ChildProcess>();

export function hardKill(child: ChildProcess): void {
  if (!child.pid || cutoverParents.has(child)) {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    return;
  }
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      child.kill("SIGKILL");
    }
  } else {
    try {
      // Process-group kill (detached children live in their own group).
      if (child.pid > 0) {
        process.kill(-child.pid, "SIGKILL");
      } else {
        child.kill("SIGKILL");
      }
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited (ESRCH)
      }
    }
  }
}

export const DAEMON_GRACEFUL_SHUTDOWN_TIMEOUT_MS = 2500;
const MAX_RETAINED_STREAM_EVENTS = 512;
const DAEMON_STDERR_RING_MAX_CHARS = 8192;
export const MAX_STDIO_LINE_BYTES = 64 * 1024 * 1024;
const DEFAULT_DAEMON_BACKOFF_DELAYS_MS: readonly number[] = [
  5_000, 15_000, 45_000,
];

function sanitizeForwardedEnv(
  env?: Record<string, string | undefined>
): Record<string, string> | undefined {
  if (!env) return undefined;
  const stripped = stripCredentialEnv(env);
  delete stripped.PYTHONPATH;
  delete stripped.PYTHONHOME;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(stripped)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Bounded O(1)-amortized diagnostic stderr ring buffer. */
class BoundedTextRing {
  private readonly _chunks = new RingBuffer<string>(32);
  private _length = 0;
  private readonly _maxChars: number;

  constructor(maxChars = DAEMON_STDERR_RING_MAX_CHARS) {
    this._maxChars = Math.max(256, maxChars);
  }

  append(text: string): void {
    if (!text) return;
    if (text.length >= this._maxChars) {
      this._chunks.clear();
      const tail = text.slice(-this._maxChars);
      this._chunks.push(tail);
      this._length = tail.length;
      return;
    }
    this._chunks.push(text);
    this._length += text.length;
    while (this._length > this._maxChars && this._chunks.length > 1) {
      const dropped = this._chunks.shift();
      if (dropped) this._length -= dropped.length;
    }
    if (this._length > this._maxChars) {
      const merged = this._chunks.toArray().join("").slice(-this._maxChars);
      this._chunks.clear();
      this._chunks.push(merged);
      this._length = merged.length;
    }
  }

  toString(): string {
    if (this._length === 0) return "";
    return this._chunks.toArray().join("").slice(-this._maxChars);
  }
}

function finalizeStreamEvents(
  ring: RingBuffer<NdjsonEvent>,
  terminal: NdjsonEvent | null
): NdjsonEvent[] {
  const out = ring.toArray();
  if (terminal && !out.includes(terminal)) {
    out.push(terminal);
  }
  return out;
}

/**
 * THE single structured-stream client.  Spawns with shell:false, pipes
 * stdin for the cooperative stop token, parses stdout with the stateful
 * protocol-fail-closed parser, escalates hard after the grace window.
 * Env is the redacted paperforgeEnrichedEnv() unless explicitly provided —
 * never merged with process.env.
 */
export function runLongTask(
  pythonExe: string,
  extraArgs: string[],
  vaultPath: string,
  argv: string[],
  opts: LongTaskOptions
): LongTaskHandle {
  const env = opts.env ?? paperforgeEnrichedEnv();
  const spawnImpl = opts.spawnFn ?? spawn;
  const child = spawnImpl(
    pythonExe,
    [...extraArgs, "-m", "paperforge", "--vault", vaultPath, ...argv],
    {
      cwd: vaultPath,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      env,
      stdio: ["pipe", "pipe", "pipe"],
    }
  );
  executeChildRegistry.add(child);
  if (opts.closeStdin) child.stdin?.end();

  const parser = new NdjsonStreamParser();
  const eventsRing = new RingBuffer<NdjsonEvent>(
    64,
    MAX_RETAINED_STREAM_EVENTS
  );
  let terminalEvent: NdjsonEvent | null = null;
  let hardKilled = false;
  let settled = false;
  // A stop the user asked for: the token may be ignored because the child is
  // inside a phase with no safe point (a cold native import in the embed
  // prepare, #330), so the kill escalation ends it without a terminal event.
  let stopRequested = false;
  let graceTimer: NodeJS.Timeout | undefined;
  // Always drain stderr: it is diagnostics for the caller, and an unread
  // stderr pipe fills (win32: ~4KB) and blocks the child mid-run.
  const stderrRing = new BoundedTextRing(8000);

  child.stdout?.setEncoding("utf-8");
  child.stdout?.on("data", (chunk: string) => {
    for (const ev of parser.feed(chunk)) {
      if (TERMINAL_EVENTS.has(ev.event) && !terminalEvent) {
        terminalEvent = ev;
      }
      eventsRing.push(ev);
      try {
        opts.onEvent(ev);
      } catch {
        // Isolate UI listener errors so remaining NDJSON events & terminal survive.
      }
    }
  });
  if (typeof child.stderr?.setEncoding === "function") {
    child.stderr.setEncoding("utf-8");
  }
  child.stderr?.on("data", (chunk: string | Buffer) => {
    stderrRing.append(chunk.toString());
  });

  const outcome = new Promise<LongTaskOutcome>((resolve) => {
    child.on("close", (code: number | null) => {
      settled = true;
      executeChildRegistry.delete(child);
      clearTimeout(graceTimer);
      parser.finishEOF();
      // #269: the EOF signature must say HOW the child died, so a killed
      // stream is distinguishable from a silent one.
      const death =
        parser.protocolFailure === "EOF without terminal event"
          ? [
              typeof code === "number" ? `exit ${code}` : "",
              child.signalCode ? `signal ${child.signalCode}` : "",
            ]
              .filter(Boolean)
              .join(", ")
          : "";
      const events = finalizeStreamEvents(eventsRing, terminalEvent);
      const terminal = terminalEvent;
      resolve({
        ok:
          !parser.protocolFailure &&
          code === 0 &&
          terminal?.event === "result" &&
          terminal.result?.ok !== false,
        exitCode: code,
        // #330: a stop we wrote the token for stays a cancellation when the
        // child had to be killed before reaching a safe point (rc != 130). A
        // stop that lost the race must not relabel a finished build: it only
        // counts while no terminal event arrived.
        cancelled:
          code === 130 ||
          terminal?.event === "cancelled" ||
          (stopRequested && !parser.terminalSeen),
        events,
        protocolFailure: parser.protocolFailure
          ? death
            ? `${parser.protocolFailure} (${death})`
            : parser.protocolFailure
          : undefined,
        stderr: stderrRing.toString(),
      });
    });
    child.on("error", (err: Error) => {
      settled = true;
      executeChildRegistry.delete(child);
      clearTimeout(graceTimer);
      resolve({
        ok: false,
        exitCode: -1,
        cancelled: false,
        events: finalizeStreamEvents(eventsRing, terminalEvent),
        protocolFailure: `spawn error: ${err.message}`,
        stderr: stderrRing.toString(),
      });
    });
  });

  return {
    stop: () => {
      if (settled || stopRequested) return;
      stopRequested = true;
      try {
        child.stdin?.write("PAPERFORGE_STOP\n");
      } catch {
        // stdin closed — the exit path still settles.
      }
      if (graceTimer) return;
      const graceMs = opts.graceMs ?? 5000;
      graceTimer = setTimeout(() => {
        if (child.exitCode === null && !hardKilled) {
          hardKilled = true;
          hardKill(child);
        }
      }, graceMs);
    },
    promise: outcome,
  };
}

// ── Host env/PATH bootstrap (moved from python-bridge, step 6 item 5) ──────

let _gitDir: string | null = null;
let _gitDirResolved = false;

/** Locate git directory via pure-JS PATH + standard locations without blocking the main thread with execFileSync. */
function resolveGitDir(): string | null {
  if (_gitDirResolved) return _gitDir;
  _gitDirResolved = true;
  const exeName = process.platform === "win32" ? "git.exe" : "git";
  const pathEnv = process.env.PATH || "";
  const candidates: string[] = [];
  for (const dir of pathEnv.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (trimmed) candidates.push(trimmed);
  }
  if (process.platform === "win32") {
    candidates.push(
      "C:\\Program Files\\Git\\cmd",
      "C:\\Program Files\\Git\\bin",
      "C:\\Program Files (x86)\\Git\\cmd"
    );
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      candidates.push(path.join(localAppData, "Programs", "Git", "cmd"));
    }
  } else {
    candidates.push("/usr/bin", "/usr/local/bin", "/opt/homebrew/bin");
  }
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, exeName))) {
        _gitDir = dir;
        return _gitDir;
      }
    } catch {
      // ignore inaccessible directory entries
    }
  }
  return _gitDir;
}

/** Redacted child env: PATH enrichment + credential strip. Never merges
 * process.env secrets into the child.
 *
 * PYTHONPATH / PYTHONHOME are removed: an inherited value (a dev checkout
 * on PYTHONPATH, a foreign PYTHONHOME) redirects `-m paperforge` away from
 * the runtime being dispatched, which makes the CLI report another
 * installation's version. */
export function paperforgeEnrichedEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.PYTHONPATH;
  delete env.PYTHONHOME;
  if (!hasExplicitProxyEnv(env)) {
    const cachedProxy = getCachedSystemProxy();
    Object.assign(
      env,
      buildProxyEnvOverlay(cachedProxy.proxyUrl, env, cachedProxy.noProxy)
    );
  }
  const plat = process.platform;
  const home = os.homedir();
  const tailExtras: string[] = [];
  const gitDir = resolveGitDir();
  if (gitDir) tailExtras.push(gitDir);
  if (plat === "darwin") {
    tailExtras.push(
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      `${home}/.local/bin`,
      `${home}/.cargo/bin`,
      `${home}/.pyenv/shims`,
      `${home}/miniforge3/bin`,
      `${home}/miniconda3/bin`
    );
  } else if (plat === "linux") {
    tailExtras.push(
      "/usr/local/bin",
      "/usr/bin",
      "/snap/bin",
      `${home}/.local/bin`,
      `${home}/.cargo/bin`,
      `${home}/.pyenv/shims`,
      `${home}/miniforge3/bin`,
      `${home}/miniconda3/bin`
    );
  } else if (plat === "win32") {
    const localAppData =
      env.LOCALAPPDATA ||
      process.env.LOCALAPPDATA ||
      (home ? path.join(home, "AppData", "Local") : "");
    const programFiles =
      env.ProgramFiles || process.env.ProgramFiles || "C:\\Program Files";
    for (const ver of ["Python314", "Python313", "Python312", "Python311"]) {
      if (localAppData) {
        const pyDir = path.join(localAppData, "Programs", "Python", ver);
        tailExtras.push(pyDir, path.join(pyDir, "Scripts"));
      }
      const pfDir = path.join(programFiles, ver);
      tailExtras.push(pfDir, path.join(pfDir, "Scripts"));
      const rootDir = `C:\\${ver}`;
      tailExtras.push(rootDir, path.join(rootDir, "Scripts"));
    }
  }
  // Children resolve binaries through PATH only. A GUI host can start with a
  // PATH that is empty or stripped to nothing usable (menu-launched apps on
  // macOS/Linux, some sandboxes); the installer then fails with "not
  // recognized" even though probing from this process worked. Keep a floor,
  // and always append fallback system directories AFTER active process PATH so
  // virtualenv/pyenv/conda/CI toolchains are never shadowed.
  const floor =
    plat === "win32"
      ? "C:\\Windows\\System32;C:\\Windows"
      : "/usr/local/bin:/usr/bin:/bin";
  const cur = env.PATH || process.env.PATH || floor;
  const seenPath = new Set<string>();
  const mergedPath: string[] = [];
  for (const part of [cur, ...tailExtras]
    .join(path.delimiter)
    .split(path.delimiter)) {
    if (!part || seenPath.has(part)) continue;
    seenPath.add(part);
    mergedPath.push(part);
  }
  env.PATH = mergedPath.join(path.delimiter);
  return stripCredentialEnv(env) as Record<string, string | undefined>;
}

export interface NodeProcessTransportOptions {
  vaultPath: string;
  /** Child process spawner (default: child_process.spawn). */
  spawnFn?: typeof spawn;
  /** Keep a warm stdio daemon alive across short execute() RPCs (default: true). */
  useDaemon?: boolean;
  /** Optional explicit path to native Rust `paperforge-daemon` binary (auto-discovered when omitted). */
  nativeDaemonPath?: string | null;
  /** Clock provider for daemon exponential backoff recovery (default: Date.now). */
  clock?: () => number;
  /** Custom exponential backoff schedule in ms (default: [5000, 15000, 45000]). */
  daemonBackoffDelaysMs?: readonly number[];
}

export class ExecuteChildRegistry extends Set<ChildProcess> {
  get(child: ChildProcess): ChildProcess | undefined {
    return this.has(child) ? child : undefined;
  }
  set(child: ChildProcess, _value?: unknown): this {
    this.add(child);
    return this;
  }
}

const executeChildRegistry = new ExecuteChildRegistry();

function reapExecuteChildrenImpl(): void {
  for (const child of [...executeChildRegistry]) {
    if (child.exitCode == null && child.signalCode == null) hardKill(child);
    executeChildRegistry.delete(child);
  }
}

interface PendingDaemonRpc {
  resolve: (stdout: string) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  op?: string;
  jobKind?: string;
  jobId?: string;
}

interface ActiveDaemonStream {
  streamId: string;
  parser: NdjsonStreamParser;
  eventsRing: RingBuffer<NdjsonEvent>;
  terminalEvent: NdjsonEvent | null;
  stopRequested: boolean;
  onEvent: (ev: NdjsonEvent) => void;
  resolve: (outcome: LongTaskOutcome) => void;
}

interface DaemonSession {
  key: string;
  child: ChildProcess;
  nextId: number;
  nextStreamSeq: number;
  bufferChunks: string[];
  bufferLength: number;
  settledAny: boolean;
  stderrRing: BoundedTextRing;
  pending: Map<number, PendingDaemonRpc>;
  streams: Map<string, ActiveDaemonStream>;
  activeJobKinds: Map<string, string>;
}

const STDIO_OVERFLOW_CHAR_THRESHOLD = Math.floor(MAX_STDIO_LINE_BYTES / 3);

function chunksExceedUtf8Limit(
  chunks: readonly string[],
  extra: string
): boolean {
  let bytes = extra.length > 0 ? Buffer.byteLength(extra, "utf8") : 0;
  if (bytes > MAX_STDIO_LINE_BYTES) return true;
  for (let i = 0; i < chunks.length; i++) {
    bytes += Buffer.byteLength(chunks[i], "utf8");
    if (bytes > MAX_STDIO_LINE_BYTES) return true;
  }
  return false;
}

export class NodeProcessTransport implements Transport {
  /** In-flight daemon children tracked for cleanup on unload. */
  static executeChildren: ExecuteChildRegistry = executeChildRegistry;
  static executeChildRegistry: ExecuteChildRegistry = executeChildRegistry;
  static children: ExecuteChildRegistry = executeChildRegistry;
  static childRegistry: ExecuteChildRegistry = executeChildRegistry;
  static _executeChildren: ExecuteChildRegistry = executeChildRegistry;
  static _childRegistry: ExecuteChildRegistry = executeChildRegistry;

  private readonly _vaultPath: string;
  private readonly _spawnFn: typeof spawn;
  private readonly _useDaemon: boolean;
  private readonly _explicitNativeDaemonPath: string | null | undefined;
  private readonly _hasCustomSpawn: boolean;
  private readonly _clock: () => number;
  private readonly _daemonBackoffDelaysMs: readonly number[];
  private _daemonFailureCount = 0;
  private _daemonBackoffUntil = 0;
  private _daemonCooldownResetPending = false;
  private _lastDaemonStderr = "";
  private _daemon: DaemonSession | null = null;
  private _swapInFlight: Promise<void> | null = null;
  private readonly _daemonListeners = new Set<
    (event: DaemonPushEvent) => void
  >();

  constructor(options: NodeProcessTransportOptions) {
    this._vaultPath = options.vaultPath;
    this._hasCustomSpawn = options.spawnFn !== undefined;
    this._spawnFn = options.spawnFn ?? spawn;
    this._useDaemon = options.useDaemon ?? true;
    this._explicitNativeDaemonPath = options.nativeDaemonPath;
    this._clock = options.clock ?? Date.now;
    this._daemonBackoffDelaysMs =
      options.daemonBackoffDelaysMs && options.daemonBackoffDelaysMs.length > 0
        ? options.daemonBackoffDelaysMs
        : DEFAULT_DAEMON_BACKOFF_DELAYS_MS;
  }

  /** Whether warm daemon RPC may be attempted now (bounded exponential backoff). */
  get _daemonSupported(): boolean {
    return this._canAttemptDaemon();
  }

  private _canAttemptDaemon(): boolean {
    if (!this._useDaemon) return false;
    if (this._daemonBackoffUntil === 0) return true;
    const now = this._clock();
    if (now < this._daemonBackoffUntil) return false;
    // Cooldown window elapsed — allow a recovery probe; reset count after full cycle.
    this._daemonBackoffUntil = 0;
    if (this._daemonCooldownResetPending) {
      this._daemonFailureCount = 0;
      this._daemonCooldownResetPending = false;
    }
    return true;
  }

  private _recordDaemonUnavailable(): void {
    this._daemonFailureCount += 1;
    const idx = Math.min(
      this._daemonFailureCount - 1,
      this._daemonBackoffDelaysMs.length - 1
    );
    const delayMs = this._daemonBackoffDelaysMs[idx] ?? 45_000;
    this._daemonBackoffUntil = this._clock() + delayMs;
    if (this._daemonFailureCount >= this._daemonBackoffDelaysMs.length) {
      this._daemonCooldownResetPending = true;
    }
  }

  private _resetDaemonBackoff(): void {
    this._daemonFailureCount = 0;
    this._daemonBackoffUntil = 0;
    this._daemonCooldownResetPending = false;
  }

  getDaemonBackoffState(): {
    failureCount: number;
    backoffUntil: number;
    inBackoff: boolean;
    cooldownResetPending: boolean;
  } {
    const now = this._clock();
    return {
      failureCount: this._daemonFailureCount,
      backoffUntil: this._daemonBackoffUntil,
      inBackoff: this._daemonBackoffUntil > 0 && now < this._daemonBackoffUntil,
      cooldownResetPending: this._daemonCooldownResetPending,
    };
  }

  /** Return bounded diagnostic tail (<= 8 KB) of warm daemon stderr. */
  getDaemonStderrTail(): string {
    return this._daemon?.stderrRing.toString() || this._lastDaemonStderr;
  }

  private _resolveNativeDaemon(): string | null {
    if (this._explicitNativeDaemonPath === null) return null;
    if (this._explicitNativeDaemonPath) {
      return (
        resolveNativeDaemonBinary({
          explicitPath: this._explicitNativeDaemonPath,
          vaultPath: this._vaultPath,
        }) ?? (this._hasCustomSpawn ? this._explicitNativeDaemonPath : null)
      );
    }
    return resolveNativeDaemonBinary({ vaultPath: this._vaultPath });
  }

  private _requireNativeDaemon(): string {
    const nativeBin = this._resolveNativeDaemon();
    if (nativeBin) return nativeBin;
    const err = new Error(
      "PaperForge native engine (paperforge-daemon) is not installed yet. Open Settings → PaperForge to download or restore the native engine."
    ) as Error & { code: string };
    err.code = "NO_NATIVE_DAEMON";
    throw err;
  }

  static reapExecuteChildren(): void {
    reapExecuteChildrenImpl();
  }
  static reapAll(): void {
    reapExecuteChildrenImpl();
  }
  static reapAllExecuteChildren(): void {
    reapExecuteChildrenImpl();
  }
  static killExecuteChildren(): void {
    reapExecuteChildrenImpl();
  }
  static killAllExecuteChildren(): void {
    reapExecuteChildrenImpl();
  }
  static clearExecuteChildren(): void {
    reapExecuteChildrenImpl();
  }

  get executeChildren(): ExecuteChildRegistry {
    return executeChildRegistry;
  }
  get executeChildRegistry(): ExecuteChildRegistry {
    return executeChildRegistry;
  }
  get children(): ExecuteChildRegistry {
    return executeChildRegistry;
  }
  get childRegistry(): ExecuteChildRegistry {
    return executeChildRegistry;
  }
  get _executeChildren(): ExecuteChildRegistry {
    return executeChildRegistry;
  }
  get _childRegistry(): ExecuteChildRegistry {
    return executeChildRegistry;
  }

  reapExecuteChildren(): void {
    reapExecuteChildrenImpl();
  }
  reapAll(): void {
    reapExecuteChildrenImpl();
  }
  reapAllExecuteChildren(): void {
    reapExecuteChildrenImpl();
  }
  killExecuteChildren(): void {
    reapExecuteChildrenImpl();
  }
  killAllExecuteChildren(): void {
    reapExecuteChildrenImpl();
  }
  clearExecuteChildren(): void {
    reapExecuteChildrenImpl();
  }

  private _ensureDaemonSession(target: {
    path: string;
    args?: string[];
    nativeBin?: string | null;
  }): DaemonSession {
    const spawnCmd = target.nativeBin || target.path;
    const spawnArgs = ["--stdio", "--idle-timeout", "300"];
    const key = `${spawnCmd}\0${spawnArgs.join("\0")}`;
    if (
      this._daemon &&
      this._daemon.key === key &&
      this._daemon.child.exitCode == null &&
      this._daemon.child.signalCode == null
    ) {
      return this._daemon;
    }
    this.shutdownDaemon();

    const env = paperforgeEnrichedEnv();
    env.PAPERFORGE_PARENT_PID = String(process.pid);
    env.PAPERFORGE_DAEMON_PUSH = "1";
    const child = this._spawnFn(spawnCmd, spawnArgs, {
      cwd: os.tmpdir(),
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    executeChildRegistry.set(child, null);

    const session: DaemonSession = {
      key,
      child,
      nextId: 1,
      nextStreamSeq: 1,
      bufferChunks: [],
      bufferLength: 0,
      settledAny: false,
      stderrRing: new BoundedTextRing(DAEMON_STDERR_RING_MAX_CHARS),
      pending: new Map(),
      streams: new Map(),
      activeJobKinds: new Map(),
    };
    this._daemon = session;

    const failPending = (reason: string): void => {
      executeChildRegistry.delete(child);
      const stderrTail = session.stderrRing.toString();
      if (stderrTail) {
        this._lastDaemonStderr = stderrTail;
      }
      const wasActive = this._daemon === session;
      if (wasActive) {
        this._daemon = null;
      }
      for (const [id, rpc] of session.pending.entries()) {
        session.pending.delete(id);
        if (rpc.timer) clearTimeout(rpc.timer);
        rpc.reject(
          Object.assign(new Error(reason), {
            daemonUnavailable: !session.settledAny,
            ...(stderrTail ? { daemonStderr: stderrTail } : {}),
          })
        );
      }
      for (const [sid, st] of session.streams.entries()) {
        session.streams.delete(sid);
        st.parser.finishEOF();
        st.resolve({
          ok: false,
          exitCode: null,
          cancelled: st.stopRequested && !st.parser.terminalSeen,
          events: finalizeStreamEvents(st.eventsRing, st.terminalEvent),
          protocolFailure: st.parser.protocolFailure ?? reason,
          stderr: stderrTail ? `${reason}\n${stderrTail}` : reason,
        });
      }
      if (wasActive)
        this._emitDaemonEvent({
          event: "daemon.disconnected",
          data: { reason },
        });
    };

    if (typeof child.stdout?.setEncoding === "function") {
      child.stdout.setEncoding("utf-8");
    }
    child.stdout?.on("data", (chunk: string | Buffer) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString();
      if (text.length === 0) return;

      let nl = text.indexOf("\n", 0);
      if (nl < 0) {
        session.bufferLength += text.length;
        if (
          session.bufferLength > STDIO_OVERFLOW_CHAR_THRESHOLD &&
          chunksExceedUtf8Limit(session.bufferChunks, text)
        ) {
          session.bufferChunks.length = 0;
          session.bufferLength = 0;
          failPending(
            `PaperForge daemon stdio buffer exceeded ${MAX_STDIO_LINE_BYTES} bytes`
          );
          hardKill(child);
          return;
        }
        session.bufferChunks.push(text);
        return;
      }

      const handleLine = (rawLine: string): boolean => {
        if (rawLine.length === 0) return true;
        if (
          rawLine.length > STDIO_OVERFLOW_CHAR_THRESHOLD &&
          Buffer.byteLength(rawLine, "utf8") > MAX_STDIO_LINE_BYTES
        ) {
          session.bufferChunks.length = 0;
          session.bufferLength = 0;
          failPending(
            `PaperForge daemon stdio buffer exceeded ${MAX_STDIO_LINE_BYTES} bytes`
          );
          hardKill(child);
          return false;
        }
        const line = rawLine.trim();
        if (!line) return true;
        let msg: {
          id?: unknown;
          event?: unknown;
          seq?: unknown;
          ts?: unknown;
          vault?: unknown;
          data?: unknown;
          exit_code?: unknown;
          stdout?: unknown;
          stderr?: unknown;
          stream_id?: unknown;
          job_id?: unknown;
          trace_id?: unknown;
          line?: unknown;
          cancelled?: unknown;
        };
        try {
          msg = JSON.parse(line);
        } catch {
          return true;
        }
        if (
          msg.event === "stream.chunk" &&
          typeof msg.stream_id === "string" &&
          msg.id === undefined
        ) {
          const st = session.streams.get(msg.stream_id);
          if (st) {
            const rawChunk =
              typeof msg.line === "string" ? `${msg.line}\n` : "";
            for (const ev of st.parser.feed(rawChunk)) {
              if (TERMINAL_EVENTS.has(ev.event) && !st.terminalEvent) {
                st.terminalEvent = ev;
              }
              st.eventsRing.push(ev);
              try {
                st.onEvent(ev);
              } catch {
                // Isolate UI listener errors so shared stdout demuxer stays alive.
              }
            }
          }
          return true;
        }
        if (
          msg.event === "stream.end" &&
          typeof msg.stream_id === "string" &&
          msg.id === undefined
        ) {
          const st = session.streams.get(msg.stream_id);
          if (st) {
            session.streams.delete(msg.stream_id);
            st.parser.finishEOF();
            const exitCode =
              typeof msg.exit_code === "number" ? msg.exit_code : null;
            const cancelledFromDaemon = Boolean(msg.cancelled);
            const stderr = typeof msg.stderr === "string" ? msg.stderr : "";
            const death =
              st.parser.protocolFailure === "EOF without terminal event" &&
              typeof exitCode === "number"
                ? `exit ${exitCode}`
                : "";
            const events = finalizeStreamEvents(
              st.eventsRing,
              st.terminalEvent
            );
            const terminal = st.terminalEvent;
            st.resolve({
              ok:
                !st.parser.protocolFailure &&
                exitCode === 0 &&
                terminal?.event === "result" &&
                terminal.result?.ok !== false,
              exitCode,
              cancelled:
                cancelledFromDaemon ||
                exitCode === 130 ||
                terminal?.event === "cancelled" ||
                (st.stopRequested && !st.parser.terminalSeen),
              events,
              protocolFailure: st.parser.protocolFailure
                ? death
                  ? `${st.parser.protocolFailure} (${death})`
                  : st.parser.protocolFailure
                : undefined,
              stderr,
              jobId: typeof msg.job_id === "string" ? msg.job_id : undefined,
              traceId:
                typeof msg.trace_id === "string" ? msg.trace_id : undefined,
            });
          }
          return true;
        }
        if (typeof msg.event === "string" && msg.id === undefined) {
          const pushEv: DaemonPushEvent = {
            event: msg.event,
            seq: typeof msg.seq === "number" ? msg.seq : undefined,
            ts: typeof msg.ts === "number" ? msg.ts : undefined,
            vault: typeof msg.vault === "string" ? msg.vault : null,
            data:
              msg.data && typeof msg.data === "object"
                ? (msg.data as Record<string, unknown>)
                : {},
          };
          if (pushEv.event === "task.updated" && pushEv.data) {
            const jid =
              typeof pushEv.data.job_id === "string" ? pushEv.data.job_id : "";
            const kind =
              typeof pushEv.data.kind === "string" ? pushEv.data.kind : "";
            const status =
              typeof pushEv.data.status === "string" ? pushEv.data.status : "";
            if (jid) {
              if (
                status === "running" ||
                status === "queued" ||
                status === "cancelling"
              ) {
                session.activeJobKinds.set(jid, kind);
              } else if (
                status === "succeeded" ||
                status === "failed" ||
                status === "cancelled"
              ) {
                session.activeJobKinds.delete(jid);
              }
            }
          }
          this._emitDaemonEvent(pushEv);
          return true;
        }
        const rpcId = typeof msg.id === "number" ? msg.id : Number(msg.id);
        const rpc = session.pending.get(rpcId);
        if (!rpc) return true;
        session.pending.delete(rpcId);
        if (rpc.timer) clearTimeout(rpc.timer);
        const firstReply = !session.settledAny;
        session.settledAny = true;
        this._resetDaemonBackoff();

        const code = typeof msg.exit_code === "number" ? msg.exit_code : 0;
        const stdout = typeof msg.stdout === "string" ? msg.stdout : "";
        const stderr = typeof msg.stderr === "string" ? msg.stderr : "";
        if (code === 0) {
          if (
            rpc.op === "upgrade.finalize_on_parent_exit" &&
            process.platform === "win32" &&
            target.nativeBin
          ) {
            cutoverParents.add(child);
          }
          this._syncActiveJobsFromRpc(session, rpc, stdout);
          rpc.resolve(stdout);
        } else {
          const err = new Error(
            stderr ? `${stderr}` : "本地服务命令执行失败，请稍后重试"
          ) as Error & {
            exitCode: number;
            stderr: string;
            stdout: string;
            technicalDetail: string;
          };
          err.exitCode = code;
          err.stderr = stderr;
          err.stdout = stdout;
          err.technicalDetail = `PaperForge command failed (exit code ${code}): ${stderr || "daemon rpc"}`;
          rpc.reject(err);
        }
        // An RPC reply confirms the transport even when the command failed.
        if (firstReply && this._daemon === session) {
          this._emitDaemonEvent({ event: "daemon.connected" });
        }
        return true;
      };

      let firstLine: string;
      if (session.bufferChunks.length === 0) {
        firstLine = text.slice(0, nl);
      } else {
        session.bufferChunks.push(text.slice(0, nl));
        firstLine = session.bufferChunks.join("");
        session.bufferChunks.length = 0;
        session.bufferLength = 0;
      }
      if (!handleLine(firstLine)) return;

      let offset = nl + 1;
      while (offset < text.length) {
        nl = text.indexOf("\n", offset);
        if (nl < 0) {
          const rem = text.slice(offset);
          if (
            rem.length > STDIO_OVERFLOW_CHAR_THRESHOLD &&
            Buffer.byteLength(rem, "utf8") > MAX_STDIO_LINE_BYTES
          ) {
            session.bufferChunks.length = 0;
            session.bufferLength = 0;
            failPending(
              `PaperForge daemon stdio buffer exceeded ${MAX_STDIO_LINE_BYTES} bytes`
            );
            hardKill(child);
            return;
          }
          session.bufferChunks.push(rem);
          session.bufferLength = rem.length;
          return;
        }
        if (!handleLine(text.slice(offset, nl))) return;
        offset = nl + 1;
      }
    });

    if (typeof child.stderr?.setEncoding === "function") {
      child.stderr.setEncoding("utf-8");
    }
    // Capture daemon stderr into a bounded 8 KB diagnostic ring buffer so
    // the OS pipe never fills AND post-crash diagnostics remain inspectable.
    child.stderr?.on("data", (chunk: string | Buffer) => {
      session.stderrRing.append(chunk.toString());
      this._lastDaemonStderr = session.stderrRing.toString();
    });

    child.on("close", (code: number | null) => {
      failPending(`PaperForge daemon exited unexpectedly (code=${code})`);
    });
    child.on("error", (err: Error) => {
      failPending(`PaperForge daemon error: ${err.message}`);
    });

    return session;
  }

  private _emitDaemonEvent(event: DaemonPushEvent): void {
    for (const listener of this._daemonListeners) {
      try {
        listener(event);
      } catch {
        // Isolate UI listener errors from transport event loop
      }
    }
  }

  onDaemonEvent(listener: (event: DaemonPushEvent) => void): () => void {
    this._daemonListeners.add(listener);
    return () => {
      this._daemonListeners.delete(listener);
    };
  }

  private async _resolveDaemonTarget(): Promise<{
    path: string;
    args: string[];
    nativeBin: string;
  }> {
    const nativeBin = this._requireNativeDaemon();
    return {
      path: nativeBin,
      args: [],
      nativeBin,
    };
  }

  hasNativeDaemonRpc(): boolean {
    return Boolean(this._resolveNativeDaemon());
  }

  getVaultPath(): string {
    return this._vaultPath;
  }

  async rpc(
    payload: Record<string, unknown>,
    timeoutMs = 30000
  ): Promise<string> {
    if (this._swapInFlight) {
      await this._swapInFlight.catch(() => undefined);
    }
    if (!this._canAttemptDaemon()) {
      const err = new Error(
        "PaperForge native daemon is temporarily in backoff; please retry shortly."
      ) as Error & { daemonUnavailable: boolean };
      err.daemonUnavailable = true;
      throw err;
    }
    try {
      return await this._rpcOnce(payload, timeoutMs);
    } catch (err: unknown) {
      if (
        err instanceof Error &&
        err.message === "PaperForge daemon shut down" &&
        this._swapInFlight
      ) {
        await this._swapInFlight.catch(() => undefined);
        return await this._rpcOnce(payload, timeoutMs);
      }
      const unavailable =
        err !== null &&
        typeof err === "object" &&
        "daemonUnavailable" in err &&
        Boolean((err as { daemonUnavailable?: unknown }).daemonUnavailable);
      if (unavailable) {
        this._recordDaemonUnavailable();
      }
      throw err;
    }
  }

  private async _rpcOnce(
    payload: Record<string, unknown>,
    timeoutMs = 30000
  ): Promise<string> {
    const target = await this._resolveDaemonTarget();
    const session = this._ensureDaemonSession(target);
    const id = session.nextId++;
    const line =
      JSON.stringify({
        vault: this._vaultPath,
        ...payload,
        id,
      }) + "\n";

    return new Promise<string>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          session.pending.delete(id);
          const timeoutErr = new Error(
            `PaperForge daemon RPC timed out after ${timeoutMs}ms`
          ) as Error & { timedOut: boolean };
          timeoutErr.timedOut = true;
          if (!this._hasProtectedDaemonWork(session)) {
            this.shutdownDaemon();
          }
          reject(timeoutErr);
        }, timeoutMs);
      }

      session.pending.set(id, {
        resolve,
        reject,
        timer,
        op: typeof payload.op === "string" ? payload.op : undefined,
        jobKind: typeof payload.kind === "string" ? payload.kind : undefined,
        jobId: typeof payload.job_id === "string" ? payload.job_id : undefined,
      });
      try {
        session.child.stdin?.write(line);
      } catch (err) {
        session.pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private _isProtectedJobKind(kind: unknown): boolean {
    if (typeof kind !== "string") return false;
    return (
      kind === "sync" ||
      kind === "ocr" ||
      kind === "embed" ||
      kind === "index" ||
      kind === "upgrade.heal" ||
      kind.startsWith("runtime.") ||
      kind.startsWith("ocr.") ||
      kind.startsWith("embed.") ||
      kind.startsWith("index.") ||
      kind.startsWith("memory.") ||
      kind.startsWith("upgrade.") ||
      kind.startsWith("background.")
    );
  }

  private _syncActiveJobsFromRpc(
    session: DaemonSession,
    rpc: PendingDaemonRpc,
    stdout: string
  ): void {
    if (
      rpc.op !== "job.submit" &&
      rpc.op !== "job.list" &&
      rpc.op !== "job.cancel"
    ) {
      return;
    }
    try {
      const parsed = JSON.parse(stdout) as Record<string, unknown>;
      if (rpc.op === "job.submit" && parsed?.accepted) {
        const job = parsed.job as Record<string, unknown> | undefined;
        const jid = typeof job?.job_id === "string" ? job.job_id : "";
        const kind = typeof job?.kind === "string" ? job.kind : "";
        const status = typeof job?.status === "string" ? job.status : "running";
        if (
          jid &&
          kind &&
          (status === "running" ||
            status === "queued" ||
            status === "cancelling")
        ) {
          session.activeJobKinds.set(jid, kind);
        }
      } else if (rpc.op === "job.list" && Array.isArray(parsed?.active)) {
        session.activeJobKinds.clear();
        for (const item of parsed.active) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          const jid = typeof rec.job_id === "string" ? rec.job_id : "";
          const kind = typeof rec.kind === "string" ? rec.kind : "";
          if (jid && kind) {
            session.activeJobKinds.set(jid, kind);
          }
        }
      } else if (
        rpc.op === "job.cancel" &&
        rpc.jobId &&
        parsed?.ok &&
        parsed?.status === "cancelled"
      ) {
        session.activeJobKinds.delete(rpc.jobId);
      }
    } catch {
      // Non-JSON RPC payload; ignore sync
    }
  }

  private _hasProtectedDaemonWork(session: DaemonSession): boolean {
    if (session.streams.size > 0) return true;
    for (const kind of session.activeJobKinds.values()) {
      if (this._isProtectedJobKind(kind)) {
        return true;
      }
    }
    for (const rpc of session.pending.values()) {
      if (
        rpc.op === "job.submit" &&
        rpc.jobKind &&
        this._isProtectedJobKind(rpc.jobKind)
      ) {
        return true;
      }
      if (rpc.op && rpc.op.startsWith("runtime.")) {
        return true;
      }
    }
    return false;
  }

  shutdownDaemon(force = false): void {
    const active = this._daemon;
    this._daemon = null;
    if (!active) return;
    executeChildRegistry.delete(active.child);
    for (const [id, rpc] of active.pending.entries()) {
      active.pending.delete(id);
      if (rpc.timer) clearTimeout(rpc.timer);
      rpc.reject(new Error("PaperForge daemon shut down"));
    }
    for (const [sid, st] of active.streams.entries()) {
      active.streams.delete(sid);
      st.parser.finishEOF();
      st.resolve({
        ok: false,
        exitCode: null,
        cancelled: st.stopRequested && !st.parser.terminalSeen,
        events: finalizeStreamEvents(st.eventsRing, st.terminalEvent),
        protocolFailure:
          st.parser.protocolFailure ?? "PaperForge daemon shut down",
        stderr: "PaperForge daemon shut down",
      });
    }
    this._emitDaemonEvent({
      event: "daemon.disconnected",
      data: { reason: "PaperForge daemon shut down" },
    });
    if (active.child.exitCode == null && active.child.signalCode == null) {
      const canGraceful =
        !force &&
        this._spawnFn === spawn &&
        Boolean(active.child.stdin && !active.child.stdin.destroyed);
      if (canGraceful) {
        try {
          active.child.stdin?.write('{"id":0,"op":"shutdown"}\n');
          active.child.stdin?.end();
        } catch {
          hardKill(active.child);
          return;
        }
        const killer = setTimeout(() => {
          if (
            active.child.exitCode == null &&
            active.child.signalCode == null
          ) {
            hardKill(active.child);
          }
        }, DAEMON_GRACEFUL_SHUTDOWN_TIMEOUT_MS);
        killer.unref?.();
      } else {
        hardKill(active.child);
      }
    }
  }

  /** Gracefully stop the warm daemon and await process exit before hot-update. */
  async shutdownDaemonAsync(force = false): Promise<void> {
    const active = this._daemon;
    if (!active) return;
    const child = active.child;
    if (child.exitCode != null || child.signalCode != null) {
      this.shutdownDaemon(force);
      return;
    }
    const hadOuterSwap = Boolean(this._swapInFlight);
    const swapWork = new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(fallbackTimer);
        resolve();
      };
      child.once("close", done);
      child.once("exit", done);
      const fallbackTimer = setTimeout(() => {
        if (child.exitCode == null && child.signalCode == null) {
          hardKill(child);
        }
        done();
      }, DAEMON_GRACEFUL_SHUTDOWN_TIMEOUT_MS + 300);
      fallbackTimer.unref?.();
      this.shutdownDaemon(force);
    }).finally(() => {
      if (this._swapInFlight === swapWork) {
        this._swapInFlight = null;
      }
    });
    if (!hadOuterSwap) {
      this._swapInFlight = swapWork;
    }
    await swapWork;
  }

  /**
   * Hold the `_swapInFlight` barrier across both daemon shutdown AND the
   * replacement operation (e.g. `fs.renameSync` on Windows) so concurrent RPCs
   * cannot respawn and re-lock the binary mid-repair.
   */
  async runWithDaemonSwap<T>(fn: () => Promise<T> | T): Promise<T> {
    const prev = this._swapInFlight;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this._swapInFlight = gate;
    try {
      if (prev) {
        await prev.catch(() => undefined);
      }
      await this.shutdownDaemonAsync();
      const result = await fn();
      this._resetDaemonBackoff();
      return result;
    } finally {
      if (this._swapInFlight === gate) {
        this._swapInFlight = null;
      }
      release();
    }
  }

  private async _executeDaemon(
    target: {
      path: string;
      args?: string[];
      nativeBin?: string | null;
    },
    argv: string[],
    options?: ExecuteOptions
  ): Promise<string> {
    const session = this._ensureDaemonSession(target);
    const id = session.nextId++;
    const timeout = options?.timeoutMs ?? 120000;
    const forwardedEnv = sanitizeForwardedEnv(options?.env);
    const payload =
      JSON.stringify({
        id,
        vault: this._vaultPath,
        argv,
        stdin: options?.stdin ?? null,
        ...(forwardedEnv ? { env: forwardedEnv } : {}),
      }) + "\n";

    return new Promise<string>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      if (timeout > 0) {
        timer = setTimeout(() => {
          session.pending.delete(id);
          const timeoutErr = new Error(
            `PaperForge command timed out after ${timeout}ms: ${argv.join(" ")}`
          ) as Error & { timedOut: boolean };
          timeoutErr.timedOut = true;
          // Kill the warm daemon so the wedged in-process request cannot leak state,
          // UNLESS a protected background job (ocr/embed/stream) is active.
          if (!this._hasProtectedDaemonWork(session)) {
            this.shutdownDaemon();
          }
          reject(timeoutErr);
        }, timeout);
      }

      session.pending.set(id, {
        resolve,
        reject,
        timer,
        op: "execute",
        jobKind: argv.find((a) => this._isProtectedJobKind(a)),
      });
      try {
        session.child.stdin?.write(payload);
      } catch (err) {
        session.pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async execute(argv: string[], options?: ExecuteOptions): Promise<string> {
    if (this._swapInFlight) {
      await this._swapInFlight.catch(() => undefined);
    }
    if (!this._canAttemptDaemon()) {
      const err = new Error(
        "PaperForge native daemon is temporarily in backoff; please retry shortly."
      ) as Error & { daemonUnavailable: boolean };
      err.daemonUnavailable = true;
      throw err;
    }
    const nativeBin = this._requireNativeDaemon();
    const runNative = () => {
      const freshBin = this._resolveNativeDaemon() || nativeBin;
      return this._executeDaemon(
        {
          path: freshBin,
          args: [],
          nativeBin: freshBin,
        },
        argv,
        options
      );
    };
    try {
      return await runNative();
    } catch (err: unknown) {
      if (
        err instanceof Error &&
        err.message === "PaperForge daemon shut down" &&
        this._swapInFlight
      ) {
        await this._swapInFlight.catch(() => undefined);
        return await runNative();
      }
      const unavailable =
        err !== null &&
        typeof err === "object" &&
        "daemonUnavailable" in err &&
        Boolean((err as { daemonUnavailable?: unknown }).daemonUnavailable);
      if (unavailable) {
        this._recordDaemonUnavailable();
      }
      throw err;
    }
  }

  private async _streamViaDaemon(
    target: {
      path: string;
      args?: string[];
      nativeBin?: string | null;
    },
    argv: string[],
    options: StreamOptions | undefined,
    queue: AsyncEventQueue<NdjsonEvent>,
    registerCancel: (cancelFn: () => void) => void
  ): Promise<LongTaskOutcome> {
    const session = this._ensureDaemonSession(target);
    const streamId = `str_${process.pid}_${session.nextStreamSeq++}`;
    const parser = new NdjsonStreamParser();
    const eventsRing = new RingBuffer<NdjsonEvent>(
      64,
      MAX_RETAINED_STREAM_EVENTS
    );

    let resolveOutcome!: (outcome: LongTaskOutcome) => void;
    const outcomePromise = new Promise<LongTaskOutcome>((resolve) => {
      resolveOutcome = resolve;
    });

    const entry: ActiveDaemonStream = {
      streamId,
      parser,
      eventsRing,
      terminalEvent: null,
      stopRequested: false,
      onEvent: (ev) => {
        queue.push(ev);
        options?.onEvent?.(ev);
      },
      resolve: resolveOutcome,
    };
    session.streams.set(streamId, entry);

    const sendBestEffortCancel = () => {
      entry.stopRequested = true;
      if (
        session.child.exitCode == null &&
        session.child.signalCode == null &&
        session.child.stdin &&
        !session.child.stdin.destroyed
      ) {
        const cancelId = session.nextId++;
        try {
          session.child.stdin.write(
            JSON.stringify({
              id: cancelId,
              op: "job.cancel",
              vault: this._vaultPath,
              stream_id: streamId,
              grace_ms: options?.graceMs ?? 4000,
              wait: false,
            }) + "\n"
          );
        } catch {
          // Daemon already closed; failPending settles the stream.
        }
      }
    };

    const rpcId = session.nextId++;
    const forwardedEnv = sanitizeForwardedEnv(options?.env);
    const reqLine =
      JSON.stringify({
        id: rpcId,
        op: "job.stream",
        vault: this._vaultPath,
        argv,
        stream_id: streamId,
        close_stdin: argv[0] === "setup",
        ...(forwardedEnv ? { env: forwardedEnv } : {}),
      }) + "\n";

    let rawAck: string;
    try {
      rawAck = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          session.pending.delete(rpcId);
          sendBestEffortCancel();
          reject(new Error("PaperForge job.stream RPC timed out"));
        }, 15000);
        session.pending.set(rpcId, { resolve, reject, timer });
        try {
          session.child.stdin?.write(reqLine);
          registerCancel(sendBestEffortCancel);
        } catch (err) {
          session.pending.delete(rpcId);
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    } catch (err) {
      session.streams.delete(streamId);
      throw err;
    }

    let ack: {
      accepted?: boolean;
      deduplicated?: boolean;
      coalesced?: boolean;
      reason?: string;
      error?: string;
      job_id?: string;
      trace_id?: string;
    };
    try {
      ack = JSON.parse(rawAck);
    } catch {
      session.streams.delete(streamId);
      return {
        ok: false,
        exitCode: -1,
        cancelled: false,
        events: finalizeStreamEvents(eventsRing, entry.terminalEvent),
        protocolFailure: `Malformed job.stream ack: ${rawAck.slice(0, 120)}`,
      };
    }

    if (!ack.accepted) {
      session.streams.delete(streamId);
      // Duplicate or coalesced submission for an already-running job:
      // surface cleanly as deduplicated (attached to existing job_id) instead of
      // raising a protocolFailure error to the user.
      if (ack.deduplicated || ack.coalesced) {
        return {
          ok: true,
          exitCode: 0,
          cancelled: false,
          events: finalizeStreamEvents(eventsRing, entry.terminalEvent),
          deduplicated: true,
          jobId: ack.job_id,
          traceId: ack.trace_id,
        };
      }
      return {
        ok: false,
        exitCode: -1,
        cancelled: false,
        events: finalizeStreamEvents(eventsRing, entry.terminalEvent),
        protocolFailure: ack.error || ack.reason || "job.stream rejected",
        stderr: ack.error || ack.reason || "",
        traceId: ack.trace_id,
      };
    }

    return outcomePromise;
  }

  stream(argv: string[], options?: StreamOptions): StreamHandle {
    const queue = new AsyncEventQueue<NdjsonEvent>();
    let stopped = false;
    let daemonStreamCancel: (() => void) | null = null;

    const outcomePromise = (async (): Promise<LongTaskOutcome> => {
      if (this._swapInFlight) {
        await this._swapInFlight.catch(() => undefined);
      }
      if (!this._canAttemptDaemon()) {
        const err = new Error(
          "PaperForge native daemon is temporarily in backoff; please retry shortly."
        ) as Error & { daemonUnavailable: boolean };
        err.daemonUnavailable = true;
        queue.fail(err);
        return {
          ok: false,
          exitCode: -1,
          cancelled: false,
          events: [],
          protocolFailure: err.message,
        };
      }
      let nativeBin: string;
      try {
        nativeBin = this._requireNativeDaemon();
      } catch (err: unknown) {
        const e = err instanceof Error ? err : new Error(String(err));
        queue.fail(e);
        return {
          ok: false,
          exitCode: -1,
          cancelled: false,
          events: [],
          protocolFailure: e.message,
        };
      }

      if (stopped) {
        queue.finish();
        return { ok: false, exitCode: null, cancelled: true, events: [] };
      }

      try {
        const outcome = await this._streamViaDaemon(
          {
            path: nativeBin,
            args: [],
            nativeBin,
          },
          argv,
          options,
          queue,
          (cancelFn) => {
            daemonStreamCancel = cancelFn;
            if (stopped) {
              cancelFn();
            }
          }
        );
        queue.finish();
        return outcome;
      } catch (err: unknown) {
        const unavailable =
          err !== null &&
          typeof err === "object" &&
          "daemonUnavailable" in err &&
          Boolean((err as { daemonUnavailable?: unknown }).daemonUnavailable);
        if (unavailable) {
          this._recordDaemonUnavailable();
        }
        const e = err instanceof Error ? err : new Error(String(err));
        queue.fail(e);
        throw e;
      }
    })();

    return {
      events: queue,
      stop: () => {
        stopped = true;
        if (daemonStreamCancel) {
          daemonStreamCancel();
        }
      },
      outcome: outcomePromise,
    };
  }
}

export const executeChildren = executeChildRegistry;
export const children = executeChildRegistry;
export const childRegistry = executeChildRegistry;
export const _executeChildren = executeChildRegistry;
export const _childRegistry = executeChildRegistry;
export function reapExecuteChildren(): void {
  reapExecuteChildrenImpl();
}
export function reapAll(): void {
  reapExecuteChildrenImpl();
}
export function reapAllExecuteChildren(): void {
  reapExecuteChildrenImpl();
}
export function killExecuteChildren(): void {
  reapExecuteChildrenImpl();
}
export function killAllExecuteChildren(): void {
  reapExecuteChildrenImpl();
}
export function clearExecuteChildren(): void {
  reapExecuteChildrenImpl();
}
