/**
 * Cross-platform Native Rust Sidecar (`paperforge-daemon`) locator & downloader.
 *
 * Pure host-filesystem & HTTPS module (zero `child_process` imports — child
 * spawning stays exclusively inside `client/node-transport.ts`).
 *
 * End users NEVER need Rust (`rustc` / `cargo`) or Python pre-installed:
 * - Precompiled single-file binaries (~2-4 MB) are published per OS/arch:
 *   Windows (`x64`, `arm64`), macOS (`arm64`, `x64` ad-hoc codesigned),
 *   and Linux (`x64`, `arm64` glibc 2.31 dynamic `-unknown-linux-gnu` — supports native `dlopen("libpdfium.so")`).
 * - Downloading directly via Node `https` + `fs.chmodSync(0o755)` avoids
 *   browser `com.apple.quarantine` attributes on macOS.
 */

import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as https from "https";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import * as tls from "tls";
import { PAPERFORGE_GITHUB_REPO } from "../constants";
export { PAPERFORGE_GITHUB_REPO };

export function nativeDaemonTargetTriple(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string | null {
  const normArch =
    arch === "arm64" || arch === "aarch64"
      ? "aarch64"
      : arch === "x64" || arch === "x86_64"
        ? "x86_64"
        : null;
  if (!normArch) return null;
  if (platform === "win32") return `${normArch}-pc-windows-msvc`;
  if (platform === "darwin") return `${normArch}-apple-darwin`;
  if (platform === "linux") return `${normArch}-unknown-linux-gnu`;
  return null;
}

export function nativeDaemonAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string | null {
  const triple = nativeDaemonTargetTriple(platform, arch);
  if (!triple) return null;
  const ext = platform === "win32" ? ".exe" : "";
  return `paperforge-daemon-${triple}${ext}`;
}

/**
 * Resolve the PaperForge home directory (`~/.paperforge` by default), honoring
 * `PAPERFORGE_HOME` when no explicit `home` directory override is supplied.
 */
export function resolvePaperForgeDataDir(
  home?: string,
  env: Record<string, string | undefined> = process.env
): string {
  if (home !== undefined) {
    return path.join(home, ".paperforge");
  }
  const envHome = env.PAPERFORGE_HOME?.trim();
  if (envHome) {
    return envHome;
  }
  return path.join(os.homedir(), ".paperforge");
}

export function managedNativeDaemonPath(
  home?: string,
  platform: NodeJS.Platform = process.platform
): string {
  const exe =
    platform === "win32" ? "paperforge-daemon.exe" : "paperforge-daemon";
  return path.join(resolvePaperForgeDataDir(home), "bin", exe);
}

export function nativeDaemonMetaFile(
  home?: string,
  platform: NodeJS.Platform = process.platform
): string {
  return path.join(
    path.dirname(managedNativeDaemonPath(home, platform)),
    ".daemon-meta.json"
  );
}

export interface NativeDaemonMeta {
  tag: string;
  sha256: string;
  binaryPath: string;
  checkedAt?: number;
}

export function readNativeDaemonMeta(
  home?: string,
  platform: NodeJS.Platform = process.platform
): NativeDaemonMeta | null {
  try {
    const raw = fs.readFileSync(nativeDaemonMetaFile(home, platform), "utf-8");
    const parsed = JSON.parse(raw) as Partial<NativeDaemonMeta>;
    if (
      typeof parsed?.tag === "string" &&
      typeof parsed?.sha256 === "string" &&
      typeof parsed?.binaryPath === "string"
    ) {
      return {
        tag: parsed.tag,
        sha256: parsed.sha256.toLowerCase(),
        binaryPath: parsed.binaryPath,
        ...(typeof parsed.checkedAt === "number"
          ? { checkedAt: parsed.checkedAt }
          : {}),
      };
    }
  } catch {
    // Missing or unreadable metadata
  }
  return null;
}

function versionedNativeDaemonPath(
  home: string | undefined,
  platform: NodeJS.Platform,
  tag: string,
  sha256: string
): string {
  const binDir = path.dirname(managedNativeDaemonPath(home, platform));
  const safeTag = tag.replace(/[^a-zA-Z0-9._-]/g, "_");
  const shortHash = sha256.slice(0, 10).toLowerCase();
  const ext = platform === "win32" ? ".exe" : "";
  return path.join(binDir, `paperforge-daemon-${safeTag}-${shortHash}${ext}`);
}

function sha256File(filePath: string): string | null {
  try {
    const buf = fs.readFileSync(filePath);
    return crypto.createHash("sha256").update(buf).digest("hex").toLowerCase();
  } catch {
    return null;
  }
}

/** Non-blocking streaming SHA-256 hash — keeps Electron UI main thread 100% responsive. */
export async function sha256FileAsync(
  filePath: string
): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const hash = crypto.createHash("sha256");
      const stream = fs.createReadStream(filePath);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("end", () => resolve(hash.digest("hex").toLowerCase()));
      stream.on("error", () => resolve(null));
    } catch {
      resolve(null);
    }
  });
}

const REMOTE_CHECKSUM_TTL_MS = 12 * 60 * 60 * 1000; // 12h remote check throttle when local binary is intact

function pruneObsoleteDaemonBinaries(
  binDir: string,
  activeBinPath: string
): void {
  try {
    const activeName = path.basename(activeBinPath).toLowerCase();
    for (const entry of fs.readdirSync(binDir)) {
      const lower = entry.toLowerCase();
      if (!lower.startsWith("paperforge-daemon-")) continue;
      if (lower === activeName) continue;
      try {
        fs.unlinkSync(path.join(binDir, entry));
      } catch {
        // Still locked by an older process on Windows; will be reaped on next update.
      }
    }
  } catch {
    // Ignore directory read errors
  }
}

export function ensureExecutableMode(
  filePath: string,
  platform: NodeJS.Platform = process.platform
): void {
  if (platform === "win32") return;
  try {
    const st = fs.statSync(filePath);
    if ((st.mode & 0o111) === 0) {
      fs.chmodSync(filePath, 0o755);
    }
  } catch {
    // Ignore read-only volume chmod errors
  }
}

function isRetryableReplaceError(err: unknown): boolean {
  const code =
    err && typeof err === "object" && "code" in err
      ? String((err as { code?: unknown }).code ?? "")
      : "";
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  try {
    const arr = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(arr, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback busy-wait for environments without SharedArrayBuffer
    }
  }
}

/**
 * Atomically replace `destPath` with `srcTmp`, safely handling Windows
 * `EPERM`/`EBUSY`/`EACCES` locks by renaming the live target aside to a `.old`
 * sibling (which Windows permits on running `.exe`/`.dll` images) before
 * swapping the staged file into place.
 */
export function replaceFileAtomicWithRetry(
  srcTmp: string,
  destPath: string,
  opts?: {
    maxRetries?: number;
    retryDelayMs?: number;
    renameFn?: (oldPath: string, newPath: string) => void;
  }
): void {
  const maxRetries = Math.max(0, opts?.maxRetries ?? 3);
  const retryDelayMs = Math.max(0, opts?.retryDelayMs ?? 30);
  const rename =
    opts?.renameFn ?? ((a: string, b: string) => fs.renameSync(a, b));
  let lastErr: unknown = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      rename(srcTmp, destPath);
      return;
    } catch (err) {
      lastErr = err;
      if (!isRetryableReplaceError(err)) {
        throw err;
      }
      if (fs.existsSync(destPath)) {
        const backupOld = `${destPath}.${process.pid}.${Date.now()}.${attempt}.old`;
        let movedAside = false;
        try {
          rename(destPath, backupOld);
          movedAside = true;
          rename(srcTmp, destPath);
          unlinkQuiet(backupOld);
          return;
        } catch (swapErr) {
          lastErr = swapErr;
          if (
            movedAside &&
            !fs.existsSync(destPath) &&
            fs.existsSync(backupOld)
          ) {
            try {
              rename(backupOld, destPath);
            } catch {
              // Preserve backupOld for manual/next-pass recovery if rollback fails
            }
          }
          if (!isRetryableReplaceError(swapErr)) {
            throw swapErr;
          }
        }
      }
      if (attempt < maxRetries) {
        sleepSyncMs(retryDelayMs * (attempt + 1));
      }
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/**
 * Rename a path with bounded retry backoff for transient Windows
 * `EPERM`/`EBUSY`/`EACCES` locks (e.g. directory swaps during skills bundle
 * updates).
 */
export function renamePathWithRetry(
  oldPath: string,
  newPath: string,
  opts?: {
    maxRetries?: number;
    retryDelayMs?: number;
    renameFn?: (a: string, b: string) => void;
  }
): void {
  const maxRetries = Math.max(0, opts?.maxRetries ?? 3);
  const retryDelayMs = Math.max(0, opts?.retryDelayMs ?? 30);
  const rename =
    opts?.renameFn ?? ((a: string, b: string) => fs.renameSync(a, b));
  let lastErr: unknown = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      rename(oldPath, newPath);
      return;
    } catch (err) {
      lastErr = err;
      if (!isRetryableReplaceError(err) || attempt >= maxRetries) {
        throw err;
      }
      sleepSyncMs(retryDelayMs * (attempt + 1));
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/**
 * Align the stable `~/.paperforge/bin/paperforge-daemon(.exe)` entry point with
 * the active content-addressed binary so external Agent MCP configs can bind to
 * one permanent path across upgrades without breaking on Windows `.exe` locks.
 */
export function syncStableDaemonEntry(
  targetPath: string,
  home?: string,
  platform: NodeJS.Platform = process.platform
): string {
  const stablePath = managedNativeDaemonPath(home, platform);
  try {
    if (!targetPath || !fs.existsSync(targetPath)) return stablePath;
    if (path.resolve(targetPath) === path.resolve(stablePath)) {
      return stablePath;
    }
    fs.mkdirSync(path.dirname(stablePath), { recursive: true });
    if (platform !== "win32") {
      const tmpLink = `${stablePath}.${process.pid}.${Date.now()}.lnk`;
      try {
        fs.symlinkSync(targetPath, tmpLink);
        fs.renameSync(tmpLink, stablePath);
        ensureExecutableMode(stablePath, platform);
      } catch {
        try {
          if (fs.existsSync(tmpLink)) fs.unlinkSync(tmpLink);
        } catch {
          // ignore
        }
      }
      return stablePath;
    }
    const tmpCopy = `${stablePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.copyFileSync(targetPath, tmpCopy);
      replaceFileAtomicWithRetry(tmpCopy, stablePath);
    } catch {
      try {
        if (fs.existsSync(tmpCopy)) fs.unlinkSync(tmpCopy);
      } catch {
        // Stable exe may be held open by an active Agent MCP session; the shim
        // itself auto-forwards via `.daemon-meta.json` when launched next time.
      }
    }
  } catch {
    // Never fail daemon setup on best-effort stable shim sync
  }
  return stablePath;
}

export const MAX_CHECKSUMS_BYTES = 256 * 1024;
export const MAX_DAEMON_BINARY_BYTES = 32 * 1024 * 1024;

function realpathSafe(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    // Walk up to the nearest existing ancestor so symlinked system prefixes
    // (e.g. `/var` -> `/private/var` on macOS) still resolve when the leaf
    // binary does not exist or was quarantined.
    const pending: string[] = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      pending.unshift(path.basename(current));
      current = parent;
      try {
        const realAncestor = fs.realpathSync(current);
        return path.join(realAncestor, ...pending);
      } catch {
        // Keep walking toward root until an ancestor exists.
      }
    }
  }
}

export function isManagedDaemonBinaryPath(
  binDir: string,
  candidatePath: string
): boolean {
  if (!binDir || !candidatePath) return false;
  try {
    if (fs.lstatSync(candidatePath).isSymbolicLink()) {
      return false;
    }
  } catch {
    // Non-existent file (e.g. quarantined/deleted): check canonical parent below.
  }
  const baseDir = realpathSafe(binDir);
  const resolved = realpathSafe(candidatePath);
  const rel = path.relative(baseDir, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return false;
  }
  const base = path.basename(resolved).toLowerCase();
  return base.startsWith("paperforge-daemon");
}

export function isValidSha256Hex(
  sha: string | undefined | null
): sha is string {
  return typeof sha === "string" && /^[a-f0-9]{64}$/i.test(sha.trim());
}

export function unlinkQuiet(filePath: string | null | undefined): void {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // Best-effort temp cleanup
  }
}

export interface ResolveNativeDaemonOptions {
  vaultPath?: string;
  explicitPath?: string | null;
  home?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  configDir?: string;
}

/**
 * Locate an installed or bundled native `paperforge-daemon` binary on disk.
 * Returns `null` if none is present yet or `PAPERFORGE_DISABLE_NATIVE_DAEMON=1`.
 */
export function resolveNativeDaemonBinary(
  opts: ResolveNativeDaemonOptions = {}
): string | null {
  if (process.env.PAPERFORGE_DISABLE_NATIVE_DAEMON === "1") {
    return null;
  }
  const plat = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const home = opts.home;
  const exeName =
    plat === "win32" ? "paperforge-daemon.exe" : "paperforge-daemon";
  const assetName = nativeDaemonAssetName(plat, arch);

  const candidates: string[] = [];
  if (opts.explicitPath) {
    candidates.push(opts.explicitPath);
  }
  if (process.env.PAPERFORGE_NATIVE_DAEMON_PATH) {
    candidates.push(process.env.PAPERFORGE_NATIVE_DAEMON_PATH);
  }
  if (
    opts.vaultPath &&
    opts.configDir &&
    process.env.PAPERFORGE_ALLOW_VAULT_DAEMON === "1"
  ) {
    const pluginBinDir = path.join(
      opts.vaultPath,
      opts.configDir,
      "plugins",
      "paperforge",
      "bin"
    );
    if (assetName) candidates.push(path.join(pluginBinDir, assetName));
    candidates.push(path.join(pluginBinDir, exeName));
  }
  if (home !== "") {
    const binDir = path.dirname(managedNativeDaemonPath(home, plat));
    const meta = readNativeDaemonMeta(home, plat);
    if (
      meta?.binaryPath &&
      isManagedDaemonBinaryPath(binDir, meta.binaryPath) &&
      isValidSha256Hex(meta.sha256)
    ) {
      try {
        if (
          fs.existsSync(meta.binaryPath) &&
          fs.statSync(meta.binaryPath).isFile() &&
          sha256File(meta.binaryPath) === meta.sha256.toLowerCase()
        ) {
          candidates.push(meta.binaryPath);
        }
      } catch {
        // Ignore unreadable/tampered meta target
      }
    }
    candidates.push(managedNativeDaemonPath(home, plat));
  }

  for (const cand of candidates) {
    try {
      if (cand && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        ensureExecutableMode(cand, plat);
        return cand;
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

function matchesNoProxy(
  hostname: string,
  noProxyRaw: string | undefined
): boolean {
  if (!noProxyRaw) return false;
  const host = hostname.toLowerCase();
  for (const rawEntry of noProxyRaw.split(",")) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    const clean = entry.replace(/:\d+$/, "");
    if (clean.startsWith(".")) {
      if (host.endsWith(clean) || host === clean.slice(1)) return true;
    } else if (host === clean || host.endsWith(`.${clean}`)) {
      return true;
    }
  }
  return false;
}

export function resolveProxyForUrl(
  targetUrl: string,
  env: Record<string, string | undefined> = process.env
): URL | null {
  let parsedTarget: URL;
  try {
    parsedTarget = new URL(targetUrl);
  } catch {
    return null;
  }
  const noProxy = env.NO_PROXY ?? env.no_proxy;
  if (matchesNoProxy(parsedTarget.hostname, noProxy)) {
    return null;
  }
  const rawProxy =
    env.PAPERFORGE_PROXY ||
    env.HTTPS_PROXY ||
    env.https_proxy ||
    env.HTTP_PROXY ||
    env.http_proxy ||
    "";
  const trimmed = rawProxy.trim();
  if (!trimmed) return null;
  try {
    const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
      ? trimmed
      : `http://${trimmed}`;
    const proxyUrl = new URL(normalized);
    if (
      proxyUrl.protocol !== "http:" &&
      proxyUrl.protocol !== "https:" &&
      proxyUrl.protocol !== "socks5:" &&
      proxyUrl.protocol !== "socks5h:" &&
      proxyUrl.protocol !== "socks:"
    ) {
      return null;
    }
    return proxyUrl;
  } catch {
    return null;
  }
}

function isSocks5ProxyProtocol(protocol: string): boolean {
  return (
    protocol === "socks5:" || protocol === "socks5h:" || protocol === "socks:"
  );
}

function readExactBytes(
  socket: net.Socket,
  count: number,
  pendingChunks: Buffer[],
  timeoutMs: number
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const drain = (): Buffer | null => {
      const total = pendingChunks.reduce((sum, b) => sum + b.length, 0);
      if (total < count) return null;
      const merged = Buffer.concat(pendingChunks);
      pendingChunks.length = 0;
      const head = merged.subarray(0, count);
      const rest = merged.subarray(count);
      if (rest.length > 0) pendingChunks.push(rest);
      return head;
    };

    const immediate = drain();
    if (immediate) {
      resolve(immediate);
      return;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const onData = (chunk: Buffer) => {
      pendingChunks.push(chunk);
      const ready = drain();
      if (ready) {
        cleanup();
        resolve(ready);
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("SOCKS5 proxy closed connection during handshake"));
    };
    timer = setTimeout(() => {
      cleanup();
      reject(new Error("SOCKS5 proxy handshake timeout"));
    }, timeoutMs);
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}

async function openSocks5ProxyTunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  timeoutMs: number
): Promise<tls.TLSSocket> {
  const proxyPort = Number(proxyUrl.port) || 1080;
  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const sock = net.connect({ host: proxyUrl.hostname, port: proxyPort });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy(
        new Error(`SOCKS5 proxy connect timeout to ${proxyUrl.hostname}`)
      );
      reject(new Error(`SOCKS5 proxy connect timeout to ${proxyUrl.hostname}`));
    }, timeoutMs);
    sock.once("connect", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(sock);
    });
    sock.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });

  const pendingChunks: Buffer[] = [];
  try {
    const hasAuth = Boolean(proxyUrl.username || proxyUrl.password);
    // RFC 1928 greeting: VER=5, NMETHODS, [NO_AUTH (0x00), optional USER/PASS (0x02)]
    socket.write(
      hasAuth
        ? Buffer.from([0x05, 0x02, 0x00, 0x02])
        : Buffer.from([0x05, 0x01, 0x00])
    );
    const greetingReply = await readExactBytes(
      socket,
      2,
      pendingChunks,
      timeoutMs
    );
    if (greetingReply[0] !== 0x05) {
      throw new Error(`Invalid SOCKS5 reply version: ${greetingReply[0]}`);
    }
    const authMethod = greetingReply[1];
    if (authMethod === 0xff) {
      throw new Error("SOCKS5 proxy rejected all authentication methods");
    }
    if (authMethod === 0x02) {
      // RFC 1929 username/password subnegotiation
      const userBuf = Buffer.from(
        decodeURIComponent(proxyUrl.username),
        "utf8"
      );
      const passBuf = Buffer.from(
        decodeURIComponent(proxyUrl.password),
        "utf8"
      );
      if (userBuf.length > 255 || passBuf.length > 255) {
        throw new Error("SOCKS5 credentials exceed 255-byte protocol limit");
      }
      socket.write(
        Buffer.concat([
          Buffer.from([0x01, userBuf.length]),
          userBuf,
          Buffer.from([passBuf.length]),
          passBuf,
        ])
      );
      const authReply = await readExactBytes(
        socket,
        2,
        pendingChunks,
        timeoutMs
      );
      if (authReply[0] !== 0x01 || authReply[1] !== 0x00) {
        throw new Error(
          `SOCKS5 authentication failed (status=${authReply[1]})`
        );
      }
    } else if (authMethod !== 0x00) {
      throw new Error(`Unsupported SOCKS5 auth method: ${authMethod}`);
    }

    // RFC 1928 CONNECT request with ATYP=0x03 (domain name resolved by proxy)
    const hostBuf = Buffer.from(targetHost, "utf8");
    if (hostBuf.length > 255) {
      throw new Error("Target hostname exceeds SOCKS5 255-byte limit");
    }
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    socket.write(
      Buffer.concat([
        Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]),
        hostBuf,
        portBuf,
      ])
    );

    const head = await readExactBytes(socket, 4, pendingChunks, timeoutMs);
    if (head[0] !== 0x05 || head[1] !== 0x00) {
      throw new Error(`SOCKS5 CONNECT failed (reply=${head[1]})`);
    }
    const atyp = head[3];
    if (atyp === 0x01) {
      await readExactBytes(socket, 6, pendingChunks, timeoutMs);
    } else if (atyp === 0x04) {
      await readExactBytes(socket, 18, pendingChunks, timeoutMs);
    } else if (atyp === 0x03) {
      const lenBuf = await readExactBytes(socket, 1, pendingChunks, timeoutMs);
      await readExactBytes(socket, lenBuf[0] + 2, pendingChunks, timeoutMs);
    } else {
      throw new Error(`Unsupported SOCKS5 reply ATYP: ${atyp}`);
    }

    // Preserve any trailing bytes received in the same TCP segment before TLS wrap
    if (pendingChunks.length > 0) {
      socket.unshift(Buffer.concat(pendingChunks));
      pendingChunks.length = 0;
    }

    const tlsSock = tls.connect({
      socket,
      servername: targetHost,
    });
    return tlsSock;
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

export function openProxyTunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  timeoutMs: number
): Promise<tls.TLSSocket> {
  if (isSocks5ProxyProtocol(proxyUrl.protocol)) {
    return openSocks5ProxyTunnel(proxyUrl, targetHost, targetPort, timeoutMs);
  }
  return new Promise((resolve, reject) => {
    const proxyPort =
      Number(proxyUrl.port) || (proxyUrl.protocol === "https:" ? 443 : 80);
    const headers: Record<string, string> = {
      Host: `${targetHost}:${targetPort}`,
    };
    if (proxyUrl.username || proxyUrl.password) {
      const creds = Buffer.from(
        `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`
      ).toString("base64");
      headers["Proxy-Authorization"] = `Basic ${creds}`;
    }
    const requester =
      proxyUrl.protocol === "https:" ? https.request : http.request;
    const req = requester({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: "CONNECT",
      path: `${targetHost}:${targetPort}`,
      headers,
      timeout: timeoutMs,
    });
    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`));
        return;
      }
      const tlsSock = tls.connect({
        socket,
        servername: targetHost,
      });
      tlsSock.once("error", reject);
      resolve(tlsSock);
    });
    req.on("timeout", () => {
      req.destroy(new Error(`Proxy CONNECT timeout to ${proxyUrl.hostname}`));
    });
    req.on("error", reject);
    req.end();
  });
}

export async function httpsGetBuffer(
  url: string,
  redirectsLeft = 5,
  timeoutMs = 15000,
  maxBytes = MAX_DAEMON_BINARY_BYTES,
  env: Record<string, string | undefined> = process.env
): Promise<Buffer> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }
  if (parsedUrl.protocol !== "https:") {
    throw new Error(`Refusing non-HTTPS URL: ${parsedUrl.protocol}`);
  }

  const proxyUrl = resolveProxyForUrl(parsedUrl.toString(), env);
  const targetPort = Number(parsedUrl.port) || 443;
  const tunnelSocket = proxyUrl
    ? await openProxyTunnel(proxyUrl, parsedUrl.hostname, targetPort, timeoutMs)
    : null;

  return new Promise((resolve, reject) => {
    const reqOpts: https.RequestOptions = tunnelSocket
      ? {
          hostname: parsedUrl.hostname,
          port: targetPort,
          path: parsedUrl.pathname + parsedUrl.search,
          headers: {
            Host: parsedUrl.host,
            "User-Agent": "PaperForge-Obsidian-Plugin/2.0",
          },
          agent: false,
          createConnection: () => tunnelSocket,
          timeout: timeoutMs,
        }
      : {
          headers: { "User-Agent": "PaperForge-Obsidian-Plugin/2.0" },
          timeout: timeoutMs,
        };

    const handleResponse = (res: http.IncomingMessage) => {
      const code = res.statusCode ?? 0;
      if (
        (code === 301 || code === 302 || code === 307 || code === 308) &&
        res.headers.location
      ) {
        res.resume();
        tunnelSocket?.destroy();
        if (redirectsLeft <= 0) {
          reject(new Error("Too many redirects"));
          return;
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(res.headers.location, parsedUrl);
        } catch {
          reject(new Error("Invalid redirect URL"));
          return;
        }
        if (nextUrl.protocol !== "https:") {
          reject(
            new Error(`Refusing non-HTTPS redirect to ${nextUrl.protocol}`)
          );
          return;
        }
        httpsGetBuffer(
          nextUrl.toString(),
          redirectsLeft - 1,
          timeoutMs,
          maxBytes,
          env
        ).then(resolve, reject);
        return;
      }
      if (code !== 200) {
        res.resume();
        tunnelSocket?.destroy();
        reject(new Error(`HTTP ${code} for ${parsedUrl.toString()}`));
        return;
      }
      const contentLen = Number(res.headers["content-length"]);
      if (Number.isFinite(contentLen) && contentLen > maxBytes) {
        res.destroy();
        tunnelSocket?.destroy();
        reject(
          new Error(
            `Response size ${contentLen} exceeds maximum allowed ${maxBytes} bytes`
          )
        );
        return;
      }
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let aborted = false;
      res.on("data", (c: Buffer) => {
        if (aborted) return;
        totalBytes += c.length;
        if (totalBytes > maxBytes) {
          aborted = true;
          res.destroy();
          tunnelSocket?.destroy();
          reject(
            new Error(`Response exceeded maximum allowed ${maxBytes} bytes`)
          );
          return;
        }
        chunks.push(c);
      });
      res.on("end", () => {
        if (!aborted) resolve(Buffer.concat(chunks));
      });
      res.on("error", (err) => {
        tunnelSocket?.destroy();
        reject(err);
      });
    };

    const req = tunnelSocket
      ? https.get(reqOpts, handleResponse)
      : https.get(parsedUrl.toString(), reqOpts, handleResponse);
    req.on("timeout", () => {
      req.destroy(new Error(`Timeout fetching ${parsedUrl.toString()}`));
      tunnelSocket?.destroy();
    });
    req.on("error", (err) => {
      tunnelSocket?.destroy();
      reject(err);
    });
  });
}

export function preferCnGithubMirrors(): boolean {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    if (
      tz === "Asia/Shanghai" ||
      tz === "Asia/Chongqing" ||
      tz === "Asia/Urumqi" ||
      tz === "Asia/Harbin"
    ) {
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export function parseChecksumForAsset(
  checksumsText: string,
  assetName: string
): string | null {
  for (const rawLine of checksumsText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!m) continue;
    const filePart = path.posix.basename(m[2].trim().replace(/\\/g, "/"));
    if (filePart === assetName) {
      return m[1].toLowerCase();
    }
  }
  return null;
}

function normalizeDaemonTag(v: string): string {
  return String(v || "")
    .trim()
    .replace(/^[vV]/, "");
}

export function nativeDaemonVersionFile(
  home?: string,
  platform: NodeJS.Platform = process.platform
): string {
  return path.join(
    path.dirname(managedNativeDaemonPath(home, platform)),
    ".daemon-version"
  );
}

export function envWithProxyOverride(
  env: Record<string, string | undefined> = process.env,
  proxyUrl?: string | null
): Record<string, string | undefined> {
  const trimmed = typeof proxyUrl === "string" ? proxyUrl.trim() : "";
  if (!trimmed) return env;
  return {
    ...env,
    PAPERFORGE_PROXY: trimmed,
    HTTPS_PROXY: trimmed,
    HTTP_PROXY: trimmed,
  };
}

let _lastNativeDaemonError: string | null = null;
const _inFlightNativeDaemonDownloads = new Map<
  string,
  Promise<string | null>
>();

/** Return the most recent actionable diagnostic from `ensureNativeDaemonDownloaded`. */
export function getLastNativeDaemonError(): string | null {
  return _lastNativeDaemonError;
}

/**
 * Quietly download, SHA-256 verify, and (when checkVersionUpdate=true) hot-align
 * the prebuilt native `paperforge-daemon` binary against plugin `version` AND
 * release `checksums.txt` SHA-256 (preventing stale binaries even under the same
 * SemVer tag and avoiding Windows `.exe` lock races via versioned binary paths).
 * Never throws.
 */
export async function ensureNativeDaemonDownloaded(
  version: string,
  opts: {
    home?: string;
    platform?: NodeJS.Platform;
    arch?: string;
    checkVersionUpdate?: boolean;
    useRemoteTtl?: boolean;
    proxyUrl?: string;
    onBeforeReplace?: () => void | Promise<void>;
    onReplace?: (swapFn: () => Promise<void> | void) => Promise<void>;
    onQuarantineSuspected?: (binDir: string) => void;
    onDiagnostic?: (message: string) => void;
    logger?: (level: "info" | "warn" | "error", message: string) => void;
    fetchBuffer?: (url: string) => Promise<Buffer>;
  } = {}
): Promise<string | null> {
  const plat = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const home = opts.home;
  const wantTag = normalizeDaemonTag(version);
  const proxyTrimmed =
    typeof opts.proxyUrl === "string" ? opts.proxyUrl.trim() : "";
  const inFlightKey = `${home ?? ""}::${plat}-${arch}::${wantTag}::${opts.checkVersionUpdate ? "1" : "0"}::${proxyTrimmed}`;
  const existingInFlight = _inFlightNativeDaemonDownloads.get(inFlightKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const run = _ensureNativeDaemonDownloadedImpl(version, opts);
  _inFlightNativeDaemonDownloads.set(inFlightKey, run);
  try {
    return await run;
  } finally {
    if (_inFlightNativeDaemonDownloads.get(inFlightKey) === run) {
      _inFlightNativeDaemonDownloads.delete(inFlightKey);
    }
  }
}

async function _ensureNativeDaemonDownloadedImpl(
  version: string,
  opts: {
    home?: string;
    platform?: NodeJS.Platform;
    arch?: string;
    checkVersionUpdate?: boolean;
    useRemoteTtl?: boolean;
    proxyUrl?: string;
    onBeforeReplace?: () => void | Promise<void>;
    onReplace?: (swapFn: () => Promise<void> | void) => Promise<void>;
    onQuarantineSuspected?: (binDir: string) => void;
    onDiagnostic?: (message: string) => void;
    logger?: (level: "info" | "warn" | "error", message: string) => void;
    fetchBuffer?: (url: string) => Promise<Buffer>;
  } = {}
): Promise<string | null> {
  const plat = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const home = opts.home;
  const legacyDest = managedNativeDaemonPath(home, plat);
  const binDir = path.dirname(legacyDest);
  const verFile = path.join(binDir, ".daemon-version");
  const metaFile = nativeDaemonMetaFile(home, plat);
  const wantTag = normalizeDaemonTag(version);
  const hasProxyOverride = Boolean(opts.proxyUrl?.trim());
  const httpEnv = envWithProxyOverride(process.env, opts.proxyUrl);
  const recordDiagnostic = (msg: string) => {
    _lastNativeDaemonError = msg;
    try {
      opts.onDiagnostic?.(msg);
    } catch {
      // Isolate callback errors
    }
    try {
      opts.logger?.("warn", msg);
    } catch {
      // Isolate logger errors
    }
  };
  _lastNativeDaemonError = null;
  const effectiveFetchBuffer = hasProxyOverride ? undefined : opts.fetchBuffer;
  const checksumFetcher =
    effectiveFetchBuffer ??
    ((u: string) => httpsGetBuffer(u, 5, 10000, MAX_CHECKSUMS_BYTES, httpEnv));
  const binaryFetcher =
    effectiveFetchBuffer ??
    ((u: string) =>
      httpsGetBuffer(u, 5, 25000, MAX_DAEMON_BINARY_BYTES, httpEnv));

  const meta = readNativeDaemonMeta(home, plat);
  const metaPathValid = Boolean(
    meta?.binaryPath && isManagedDaemonBinaryPath(binDir, meta.binaryPath)
  );
  let existingPath: string | null = null;
  let installedSha: string | null = null;
  let installedTag = "";
  let suspectedQuarantine = false;

  try {
    if (meta?.binaryPath && metaPathValid) {
      if (
        fs.existsSync(meta.binaryPath) &&
        fs.statSync(meta.binaryPath).size > 0
      ) {
        ensureExecutableMode(meta.binaryPath, plat);
        existingPath = meta.binaryPath;
        installedTag = normalizeDaemonTag(meta.tag);
        // Async non-blocking hash of live bytes on disk — verifies integrity
        // without freezing Electron's UI thread on a 3MB synchronous read.
        installedSha = await sha256FileAsync(meta.binaryPath);
      } else if (plat === "win32") {
        // Metadata points to a binary we previously installed, yet the .exe vanished
        // (typical Windows Defender quarantine signature).
        suspectedQuarantine = true;
      }
    }
    if (
      !existingPath &&
      fs.existsSync(legacyDest) &&
      fs.statSync(legacyDest).size > 0
    ) {
      ensureExecutableMode(legacyDest, plat);
      existingPath = legacyDest;
      installedTag = fs.existsSync(verFile)
        ? normalizeDaemonTag(fs.readFileSync(verFile, "utf-8"))
        : "";
      installedSha = await sha256FileAsync(legacyDest);
    }
  } catch {
    if (plat === "win32" && meta?.binaryPath && metaPathValid) {
      suspectedQuarantine = true;
    }
  }

  const existingCorrupted = Boolean(
    meta &&
    metaPathValid &&
    existingPath &&
    path.resolve(existingPath) === path.resolve(meta.binaryPath) &&
    (!isValidSha256Hex(meta.sha256) ||
      !installedSha ||
      installedSha !== meta.sha256.toLowerCase())
  );

  if (suspectedQuarantine) {
    try {
      opts.onQuarantineSuspected?.(binDir);
    } catch {
      // Isolate UI notification callback errors
    }
  }

  if (
    existingPath &&
    !existingCorrupted &&
    (!opts.checkVersionUpdate || !wantTag)
  ) {
    return existingPath;
  }

  // Zero-network fast path: when tag matches, live binary SHA-256 matches
  // recorded metadata (proving local bytes are uncorrupted), and we verified
  // remotely within the last 12h, skip the startup GitHub HTTPS round-trip.
  if (
    (!opts.fetchBuffer || opts.useRemoteTtl === true) &&
    existingPath &&
    !existingCorrupted &&
    meta &&
    metaPathValid &&
    installedTag === wantTag &&
    installedSha &&
    installedSha === meta.sha256 &&
    typeof meta.checkedAt === "number" &&
    Date.now() - meta.checkedAt < REMOTE_CHECKSUM_TTL_MS
  ) {
    if (!fs.existsSync(legacyDest)) {
      syncStableDaemonEntry(existingPath, home, plat);
    }
    return existingPath;
  }

  const assetName = nativeDaemonAssetName(plat, arch);
  const tag = wantTag;
  if (!assetName || !tag) {
    recordDiagnostic(
      `Unsupported target (${plat}-${arch}) or missing version tag for paperforge-daemon`
    );
    return existingCorrupted ? null : existingPath;
  }

  const baseRelease = `https://github.com/${PAPERFORGE_GITHUB_REPO}/releases/download/${tag}`;
  const cnMirrors = [
    `https://ghfast.top/${baseRelease}`,
    `https://gh-proxy.com/${baseRelease}`,
  ];
  const bases = preferCnGithubMirrors()
    ? [...cnMirrors, baseRelease]
    : [baseRelease, ...cnMirrors];

  // PF-SEC-001: Authoritative checksums.txt MUST be fetched ONLY from official
  // github.com (never from third-party mirrors), failing closed if unreachable.
  let expectedSha: string | null = null;
  try {
    const checksumBuf = await checksumFetcher(`${baseRelease}/checksums.txt`);
    expectedSha = parseChecksumForAsset(
      checksumBuf.toString("utf-8"),
      assetName
    );
    if (!expectedSha) {
      recordDiagnostic(
        `paperforge-daemon: ${assetName} missing from ${tag} checksums.txt`
      );
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    recordDiagnostic(
      `paperforge-daemon: checksum fetch failed for ${tag}: ${msg}`
    );
    expectedSha = null;
  }
  if (!expectedSha) {
    return existingCorrupted ? null : existingPath;
  }

  // Content-addressed short-circuit: only skip download when BOTH tag AND
  // actual binary SHA-256 match the official published checksums.txt!
  if (
    existingPath &&
    installedTag === tag &&
    installedSha &&
    installedSha === expectedSha
  ) {
    if (meta && metaPathValid) {
      try {
        const refreshed: NativeDaemonMeta = {
          ...meta,
          checkedAt: Date.now(),
        };
        const refreshTmp = `${metaFile}.${process.pid}.${Date.now()}.tmp`;
        try {
          fs.writeFileSync(
            refreshTmp,
            JSON.stringify(refreshed, null, 2),
            "utf-8"
          );
          replaceFileAtomicWithRetry(refreshTmp, metaFile);
        } finally {
          unlinkQuiet(refreshTmp);
        }
      } catch {
        // Best-effort timestamp refresh
      }
    }
    return existingPath;
  }

  for (const base of bases) {
    let tmpPath: string | null = null;
    let metaTmp: string | null = null;
    try {
      const binBuf = await binaryFetcher(`${base}/${assetName}`);
      const actualSha = crypto
        .createHash("sha256")
        .update(binBuf)
        .digest("hex")
        .toLowerCase();
      if (actualSha !== expectedSha) {
        recordDiagnostic(
          `paperforge-daemon: SHA-256 mismatch from ${base} (expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)})`
        );
        continue;
      }

      fs.mkdirSync(binDir, { recursive: true });
      // Write to a content-addressed versioned filename so Windows NEVER fails
      // trying to overwrite a currently running `paperforge-daemon.exe`.
      const targetPath = versionedNativeDaemonPath(home, plat, tag, actualSha);
      tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, binBuf, { mode: 0o755 });
      ensureExecutableMode(tmpPath, plat);
      const replacingActiveBinary = existingPath !== null;
      const repairingSamePath =
        existingPath !== null &&
        path.resolve(existingPath) === path.resolve(targetPath);

      const promoteBinary = () => {
        try {
          replaceFileAtomicWithRetry(tmpPath!, targetPath);
        } catch {
          // Target already exists with identical content-addressed hash
          if (
            fs.existsSync(targetPath) &&
            sha256File(targetPath) === actualSha
          ) {
            unlinkQuiet(tmpPath);
          } else {
            throw new Error(`Failed to stage daemon binary at ${targetPath}`);
          }
        }
        ensureExecutableMode(targetPath, plat);

        // Atomically flip metadata pointer to the new binary BEFORE stopping old daemon
        const nextMeta: NativeDaemonMeta = {
          tag,
          sha256: actualSha,
          binaryPath: targetPath,
          checkedAt: Date.now(),
        };
        metaTmp = `${metaFile}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(metaTmp, JSON.stringify(nextMeta, null, 2), "utf-8");
        replaceFileAtomicWithRetry(metaTmp, metaFile);
        metaTmp = null;
        try {
          fs.writeFileSync(verFile, tag, "utf-8");
        } catch {
          // Non-fatal legacy version marker write
        }
      };

      if (replacingActiveBinary && opts.onReplace) {
        await opts.onReplace(promoteBinary);
      } else {
        if (repairingSamePath && opts.onBeforeReplace) {
          try {
            await opts.onBeforeReplace();
          } catch {
            // Best-effort release before repairing same-path corrupted binary
          }
        }
        promoteBinary();
        if (existingPath && !repairingSamePath && opts.onBeforeReplace) {
          try {
            await opts.onBeforeReplace();
          } catch {
            // Best-effort old daemon shutdown after atomic pointer flip
          }
        }
      }
      _lastNativeDaemonError = null;
      syncStableDaemonEntry(targetPath, home, plat);
      pruneObsoleteDaemonBinaries(binDir, targetPath);
      return targetPath;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      recordDiagnostic(
        `paperforge-daemon: download failed from ${base}: ${msg}`
      );
    } finally {
      unlinkQuiet(tmpPath);
      unlinkQuiet(metaTmp);
    }
  }
  return existingCorrupted ? null : existingPath;
}

export interface ObsidianRequestUrlOptions {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  throw?: boolean;
}

export interface ObsidianRequestUrlResponse {
  status: number;
  arrayBuffer?: ArrayBuffer;
  text?: string;
}

export type ObsidianRequestUrlFn = (
  request: ObsidianRequestUrlOptions
) => Promise<ObsidianRequestUrlResponse>;

/**
 * Wrap Obsidian's `requestUrl` so plugin-initiated downloads automatically
 * inherit Electron/Chromium's system proxy & PAC rules while preserving our
 * fail-closed HTTPS-only and byte-limit invariants.
 */
export function createObsidianRequestFetcher(
  requestUrlFn: ObsidianRequestUrlFn,
  maxBytes: number = MAX_DAEMON_BINARY_BYTES,
  timeoutMs: number = 15000
): (url: string) => Promise<Buffer> {
  return async (url: string): Promise<Buffer> => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new Error(`Invalid URL: ${url}`);
    }
    if (parsedUrl.protocol !== "https:") {
      throw new Error(`Refusing non-HTTPS URL: ${parsedUrl.protocol}`);
    }
    const effectiveTimeoutMs = parsedUrl.pathname.endsWith("/checksums.txt")
      ? Math.min(timeoutMs, 10000)
      : timeoutMs;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new Error(
            `Request timed out after ${effectiveTimeoutMs}ms for ${parsedUrl.toString()}`
          )
        );
      }, effectiveTimeoutMs);
    });
    const res = await Promise.race([
      requestUrlFn({
        url: parsedUrl.toString(),
        method: "GET",
        headers: { "User-Agent": "PaperForge-Obsidian-Plugin/2.0" },
        throw: false,
      }),
      timeoutPromise,
    ]).finally(() => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    });
    if (res.status !== 200) {
      throw new Error(`HTTP ${res.status} for ${parsedUrl.toString()}`);
    }
    const buf =
      res.arrayBuffer != null
        ? Buffer.from(res.arrayBuffer)
        : Buffer.from(String(res.text ?? ""), "utf-8");
    if (buf.length > maxBytes) {
      throw new Error(
        `Response size ${buf.length} exceeds maximum allowed ${maxBytes} bytes`
      );
    }
    return buf;
  };
}

export interface OfflineDaemonImportResult {
  ok: boolean;
  installedPath?: string;
  message: string;
  bytes?: number;
}

const MIN_OFFLINE_DAEMON_BYTES = 1024 * 1024; // 1 MB

function detectExecutablePlatform(header: Buffer): NodeJS.Platform | null {
  if (header.length < 4) return null;
  // Windows PE: "MZ"
  if (header[0] === 0x4d && header[1] === 0x5a) {
    return "win32";
  }
  // Linux ELF: \x7fELF
  if (
    header[0] === 0x7f &&
    header[1] === 0x45 &&
    header[2] === 0x4c &&
    header[3] === 0x46
  ) {
    return "linux";
  }
  // macOS Mach-O / Universal Fat binary
  const be = header.readUInt32BE(0);
  if (
    be === 0xfeedface ||
    be === 0xfeedfacf ||
    be === 0xcefaedfe ||
    be === 0xcffaedfe ||
    be === 0xcafebabe ||
    be === 0xbebafeca
  ) {
    return "darwin";
  }
  return null;
}

function platformDisplayName(plat: NodeJS.Platform): string {
  if (plat === "win32") return "Windows (PE)";
  if (plat === "darwin") return "macOS (Mach-O)";
  if (plat === "linux") return "Linux (ELF)";
  return plat;
}

/**
 * Validate and install a user-supplied offline `paperforge-daemon` binary.
 * Enforces regular-file check, minimum 1 MB size, executable magic bytes, and
 * current-platform matching (unless explicitly overridden via `opts.targetName`).
 */
export function importOfflineDaemonBinary(
  sourcePath: string,
  opts?: { destDir?: string; targetName?: string }
): OfflineDaemonImportResult {
  const src = String(sourcePath ?? "").trim();
  if (!src) {
    return { ok: false, message: "请选择有效的本地核心程序文件。" };
  }

  let st: fs.Stats;
  try {
    st = fs.statSync(src);
  } catch {
    return { ok: false, message: "所选文件不存在或无法读取。" };
  }

  if (!st.isFile()) {
    return { ok: false, message: "所选路径不是普通文件，无法导入。" };
  }

  if (st.size < MIN_OFFLINE_DAEMON_BYTES) {
    return {
      ok: false,
      bytes: st.size,
      message: `所选文件过小（${st.size} bytes，不足 1 MB），不是有效的本地核心程序包。`,
    };
  }

  const magic = Buffer.alloc(4);
  let fd: number | null = null;
  let bytesRead = 0;
  try {
    fd = fs.openSync(src, "r");
    bytesRead = fs.readSync(fd, magic, 0, 4, 0);
  } catch {
    return {
      ok: false,
      bytes: st.size,
      message: "读取文件头失败，请检查文件权限。",
    };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }

  if (bytesRead < 4) {
    return {
      ok: false,
      bytes: st.size,
      message: "文件头不完整，无法校验可执行格式。",
    };
  }

  const detectedPlatform = detectExecutablePlatform(magic);
  if (!detectedPlatform) {
    return {
      ok: false,
      bytes: st.size,
      message:
        "文件头校验未通过：所选文件不是有效的可执行程序（仅支持 Windows PE / macOS Mach-O / Linux ELF）。",
    };
  }

  const explicitTargetName = opts?.targetName?.trim() || "";
  if (!explicitTargetName && detectedPlatform !== process.platform) {
    return {
      ok: false,
      bytes: st.size,
      message: `平台不匹配：所选文件为 ${platformDisplayName(detectedPlatform)}，但当前系统为 ${platformDisplayName(process.platform)}。`,
    };
  }

  const destDir =
    opts?.destDir?.trim() || path.dirname(managedNativeDaemonPath());
  const targetName =
    explicitTargetName ||
    (process.platform === "win32"
      ? "paperforge-daemon.exe"
      : "paperforge-daemon");
  const installedPath = path.join(destDir, targetName);
  const tmpPath = `${installedPath}.${process.pid}.${Date.now()}.tmp`;

  try {
    fs.mkdirSync(destDir, { recursive: true });
    fs.copyFileSync(src, tmpPath);
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(tmpPath, 0o755);
      } catch {
        // Ignore read-only chmod errors
      }
    }
    try {
      replaceFileAtomicWithRetry(tmpPath, installedPath);
    } catch {
      unlinkQuiet(tmpPath);
      fs.copyFileSync(src, installedPath);
    }
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(installedPath, 0o755);
      } catch {
        // Ignore read-only chmod errors
      }
    }
    return {
      ok: true,
      installedPath,
      bytes: st.size,
      message: "本地核心程序导入成功，已通过文件大小与格式校验。",
    };
  } catch (err) {
    unlinkQuiet(tmpPath);
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      bytes: st.size,
      message: `复制核心程序失败：${detail}`,
    };
  }
}
