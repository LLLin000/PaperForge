/**
 * Transport — Host-independent execution abstraction for PaperForgeClient.
 *
 * Implements the boundary established in ADR 0003: presentation views depend
 * only on PaperForgeClient; PaperForgeClient depends only on Transport.
 */

/** #137 structured-stream NDJSON event (frozen 10-event vocabulary). */
export interface NdjsonEvent {
  schema_version: number;
  event: string;
  operation: string;
  total?: number;
  current?: number;
  item_id?: string;
  status?: string;
  result?: Record<string, unknown> | null;
  [key: string]: unknown;
}

/** Terminal outcome of one structured-stream operation. */
export interface LongTaskOutcome {
  ok: boolean;
  exitCode: number | null;
  cancelled: boolean;
  events: NdjsonEvent[];
  protocolFailure?: string;
  /** Bounded tail of the child's stderr. Always drained: an unread stderr
   * pipe deadlocks a chatty child (win32 pipes are small). */
  stderr?: string;
  /** Unified Rust daemon job identifier when executed via `job.stream`. */
  jobId?: string;
  /** True when the daemon deduplicated a duplicate click onto an already-running job. */
  deduplicated?: boolean;
  /** End-to-end correlation identifier for daemon jobs, notices, and logs. */
  traceId?: string;
}

/** Last completed (or failed) streamed operation, for failure diagnostics. */
export interface StreamDiagnostics {
  operationId: string;
  argv: string[];
  ok: boolean;
  exitCode: number | null;
  cancelled: boolean;
  protocolFailure?: string;
  stderr: string;
  eventCount: number;
  lastEvent: NdjsonEvent | null;
  finishedAt: number;
}

export interface ExecuteOptions {
  timeoutMs?: number;
  stdin?: string;
  env?: Record<string, string | undefined>;
  /** Explicit interpreter, bypassing the published runtime pointer. */
  pythonExe?: string;
}

export interface StreamOptions {
  graceMs?: number;
  env?: Record<string, string | undefined>;
  /** Explicit interpreter, bypassing the published runtime pointer. */
  pythonExe?: string;
  onEvent?: (event: NdjsonEvent) => void;
}

export interface StreamHandle {
  /** Asynchronous iterable yielding structured #137 NDJSON events. */
  events: AsyncIterable<NdjsonEvent>;
  /** Cooperative cancellation trigger. */
  stop: () => void;
  /** Settles at terminal/exit; startup failures reject with their machine code. */
  outcome: Promise<LongTaskOutcome>;
}

/** Asynchronous push event emitted by the warm ControlDaemon over duplex stdout. */
export interface DaemonPushEvent {
  event:
    | "task.updated"
    | "notice.push"
    | "state.changed"
    | "storage.updated"
    | "storage.op.progress"
    | "vault.delta"
    | "activity.progress"
    | "activity.settled"
    | string;
  seq?: number;
  ts?: number;
  vault?: string | null;
  data?: Record<string, unknown>;
}

export interface Transport {
  /**
   * Execute a PaperForge subcommand to completion, returning raw stdout string.
   * Rejects on non-zero exit code, timeout, or spawn failure.
   */
  execute(argv: string[], options?: ExecuteOptions): Promise<string>;

  /**
   * Launch a PaperForge subcommand in streaming mode (#137 NDJSON).
   */
  stream(argv: string[], options?: StreamOptions): StreamHandle;

  /**
   * Optional direct control-plane RPC to the warm ControlDaemon (job.submit,
   * daemon.health, notice.list, etc.).
   */
  rpc?(payload: Record<string, unknown>, timeoutMs?: number): Promise<string>;

  /**
   * Optional subscription to server-pushed ControlDaemon events.
   */
  onDaemonEvent?(listener: (event: DaemonPushEvent) => void): () => void;

  /** Optional diagnostic helper returning bounded tail of warm daemon stderr. */
  getDaemonStderrTail?(): string;

  /** Optional helper returning the vault root path bound to this transport. */
  getVaultPath?(): string;

  /**
   * Open the external runtime installer in a terminal window. Optional: only
   * hosts that can spawn a visible console (desktop) implement it.
   */
  launchRuntimeInstaller?(
    action: "install" | "update" | "repair",
    version: string,
    options?: {
      allowUvDownload?: boolean;
      proxyUrl?: string;
      preferCnMirror?: boolean;
    }
  ): { ok: boolean; python?: string; error?: string; logPath?: string };
}

/**
 * O(1) circular ring buffer (zero `Array.prototype.shift()` O(n) copies).
 * Supports both bounded eviction (overwrite oldest on overflow) and unbounded
 * power-of-two dynamic growth.
 */
export class RingBuffer<T> {
  private _buf: Array<T | undefined>;
  private _head = 0;
  private _tail = 0;
  private _size = 0;
  private _mask: number;
  private readonly _maxCapacity: number;

  constructor(initialCapacity = 64, maxCapacity = 0) {
    let cap = 1;
    const minCap = Math.max(8, initialCapacity);
    while (cap < minCap) cap <<= 1;
    this._buf = new Array<T | undefined>(cap);
    this._mask = cap - 1;
    this._maxCapacity = maxCapacity > 0 ? maxCapacity : 0;
  }

  get length(): number {
    return this._size;
  }

  push(item: T): void {
    if (this._maxCapacity > 0 && this._size >= this._maxCapacity) {
      // Bounded ring: evict oldest in O(1)
      this._buf[this._head] = undefined;
      this._head = (this._head + 1) & this._mask;
      this._size -= 1;
    } else if (this._size === this._buf.length) {
      this._grow();
    }
    this._buf[this._tail] = item;
    this._tail = (this._tail + 1) & this._mask;
    this._size += 1;
  }

  shift(): T | undefined {
    if (this._size === 0) return undefined;
    const item = this._buf[this._head];
    this._buf[this._head] = undefined;
    this._head = (this._head + 1) & this._mask;
    this._size -= 1;
    return item;
  }

  peekLast(): T | undefined {
    if (this._size === 0) return undefined;
    return this._buf[(this._tail - 1) & this._mask];
  }

  toArray(): T[] {
    const out = new Array<T>(this._size);
    for (let i = 0; i < this._size; i++) {
      out[i] = this._buf[(this._head + i) & this._mask] as T;
    }
    return out;
  }

  clear(): void {
    this._buf.fill(undefined);
    this._head = 0;
    this._tail = 0;
    this._size = 0;
  }

  private _grow(): void {
    const nextCap = this._buf.length << 1;
    const nextBuf = new Array<T | undefined>(nextCap);
    for (let i = 0; i < this._size; i++) {
      nextBuf[i] = this._buf[(this._head + i) & this._mask];
    }
    this._buf = nextBuf;
    this._head = 0;
    this._tail = this._size;
    this._mask = nextCap - 1;
  }
}

/**
 * Lightweight, dependency-free async queue implementing AsyncIterable.
 * Backed by O(1) circular RingBuffers (zero O(n) Array.shift()) with a bounded
 * default capacity so unconsumed streams cannot grow unbounded in memory.
 */
export class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly _queue: RingBuffer<T>;
  private readonly _resolvers = new RingBuffer<{
    resolve: (value: IteratorResult<T>) => void;
    reject: (error: Error) => void;
  }>(16);
  private _done = false;
  private _error: Error | null = null;

  constructor(maxBufferedEvents = 4096) {
    this._queue = new RingBuffer<T>(64, maxBufferedEvents);
  }

  get bufferedCount(): number {
    return this._queue.length;
  }

  push(item: T): void {
    if (this._done) return;
    const pending = this._resolvers.shift();
    if (pending) {
      pending.resolve({ value: item, done: false });
    } else {
      this._queue.push(item);
    }
  }

  finish(): void {
    if (this._done) return;
    this._done = true;
    while (this._resolvers.length > 0) {
      const pending = this._resolvers.shift()!;
      pending.resolve({ value: undefined as unknown as T, done: true });
    }
  }

  fail(err: Error): void {
    if (this._done) return;
    this._error = err;
    this._done = true;
    while (this._resolvers.length > 0) {
      this._resolvers.shift()!.reject(err);
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this._queue.length > 0) {
          return Promise.resolve({ value: this._queue.shift()!, done: false });
        }
        if (this._done) {
          if (this._error) return Promise.reject(this._error);
          return Promise.resolve({
            value: undefined as unknown as T,
            done: true,
          });
        }
        return new Promise<IteratorResult<T>>((resolve, reject) => {
          this._resolvers.push({ resolve, reject });
        });
      },
    };
  }
}
