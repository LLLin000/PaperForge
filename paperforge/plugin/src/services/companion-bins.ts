/**
 * Companion Rust binary manager (`paperforge-embed`, `paperforge-ocr-rs`,
 * `paperforge-fetch`, `paperforge-trans`).
 *
 * Pure host-filesystem, zlib & HTTPS module (zero `child_process` imports).
 * Installs verified sibling binaries directly alongside `paperforge-daemon`
 * in `~/.paperforge/bin/` so `paperforge-daemon`'s sibling discovery finds
 * them automatically without any PATH mutation or user configuration.
 *
 * Security invariants (reused from `native-daemon.ts`):
 * - PF-SEC-001: `checksums.txt` / `SHA256SUMS.txt` is fetched ONLY from
 *   official `github.com`, failing closed if unreachable or if the target
 *   asset is missing.
 * - Downloads verify SHA-256 against the official checksum manifest BEFORE
 *   staging or extracting.
 * - Archive companions stream directly to a temp file and extract via pure
 *   Node.js `zlib` (no `child_process`, bounded RAM, path-traversal safe).
 * - Writes use temp-file + atomic `renameSync` (never truncating an existing
 *   live binary on mismatch or network failure) and `chmod 0o755` on Unix.
 * - Non-blocking best-effort: never throws to callers or crashes startup.
 */

import * as crypto from "crypto";
import * as fs from "fs";
import type * as http from "http";
import * as https from "https";
import * as path from "path";
import * as zlib from "zlib";
import {
  MAX_CHECKSUMS_BYTES,
  PAPERFORGE_GITHUB_REPO,
  ensureExecutableMode,
  envWithProxyOverride,
  httpsGetBuffer,
  isValidSha256Hex,
  managedNativeDaemonPath,
  nativeDaemonTargetTriple,
  openProxyTunnel,
  parseChecksumForAsset,
  preferCnGithubMirrors,
  resolveProxyForUrl,
  sha256FileAsync,
  unlinkQuiet,
} from "./native-daemon";

export type CompanionBinaryName =
  | "paperforge-embed"
  | "paperforge-ocr-rs"
  | "paperforge-fetch"
  | "paperforge-trans";

export type CompanionBinaryId = "embed" | "ocr" | "fetch" | "trans";

const COMPANION_ID_TO_NAME: Readonly<
  Record<CompanionBinaryId, CompanionBinaryName>
> = {
  embed: "paperforge-embed",
  ocr: "paperforge-ocr-rs",
  fetch: "paperforge-fetch",
  trans: "paperforge-trans",
};

export interface CompanionBinarySpec {
  readonly name: CompanionBinaryName;
  readonly repo: string;
  readonly defaultTag: string;
  readonly assetPrefix: string;
  readonly stableFilenameBase: string;
  readonly metaFilename: string;
  readonly maxBinaryBytes: number;
  readonly envOverride: string;
  /** Linux C library suffix for raw-binary release asset triples (defaults to `"musl"`). */
  readonly linuxLibc?: "musl" | "gnu";
  /** Official checksum manifest filename in release assets (defaults to `"checksums.txt"`). */
  readonly checksumFilename?: string;
  /** Archive format for bundled releases (omitted for bare raw executables). */
  readonly archive?: "zip" | "tar.gz";
  /**
   * Explicit per-target (`${platform}-${arch}`) archive asset templates.
   * `{tag}` is replaced with the resolved release tag when present.
   */
  readonly archiveAssets?: Partial<Record<string, string>>;
  /** Optional sibling asset directories extracted next to the binary (e.g. `["fonts"]`). */
  readonly bundleSubdirs?: readonly string[];
  /**
   * Optional sibling files (matched by case-insensitive basename at any archive
   * depth) extracted atomically directly into `binDir` beside the binary
   * (e.g. `["libpdfium.so", "libpdfium.dylib", "pdfium.dll"]`).
   */
  readonly bundleRootFiles?: readonly string[];
}

export const MAX_COMPANION_BINARY_BYTES = 64 * 1024 * 1024;
export const MAX_COMPANION_ARCHIVE_BYTES = 140 * 1024 * 1024;
const MAX_EXTRACTED_FILE_BYTES = 256 * 1024 * 1024;
const MAX_EXTRACTED_TOTAL_BYTES = 512 * 1024 * 1024;
const ARCHIVE_DOWNLOAD_TIMEOUT_MS = 180_000;
const REMOTE_CHECKSUM_TTL_MS = 12 * 60 * 60 * 1000; // 12h remote check throttle

export const COMPANION_BINARY_SPECS: Readonly<
  Record<CompanionBinaryName, CompanionBinarySpec>
> = {
  "paperforge-embed": {
    name: "paperforge-embed",
    repo: "LLLin000/PaperForge-embed",
    defaultTag: "v0.2.0",
    assetPrefix: "paperforge-embed",
    stableFilenameBase: "paperforge-embed",
    metaFilename: ".embed-meta.json",
    maxBinaryBytes: MAX_COMPANION_BINARY_BYTES,
    envOverride: "PAPERFORGE_EMBED_BIN",
    linuxLibc: "musl",
  },
  "paperforge-ocr-rs": {
    name: "paperforge-ocr-rs",
    repo: "LLLin000/PaperForge-ocr",
    defaultTag: "v0.2.2",
    assetPrefix: "paperforge-ocr-rs",
    stableFilenameBase: "paperforge-ocr-rs",
    metaFilename: ".ocr-rs-meta.json",
    maxBinaryBytes: MAX_COMPANION_BINARY_BYTES,
    envOverride: "PAPERFORGE_OCR_BIN",
    linuxLibc: "gnu",
  },
  "paperforge-fetch": {
    name: "paperforge-fetch",
    repo: "LLLin000/paperforge-fetch",
    defaultTag: "v0.1.7",
    assetPrefix: "paperforge-fetch",
    stableFilenameBase: "paperforge-fetch",
    metaFilename: ".fetch-meta.json",
    checksumFilename: "checksums.txt",
    maxBinaryBytes: MAX_COMPANION_BINARY_BYTES,
    envOverride: "PAPERFORGE_FETCH_BIN",
    archive: "zip",
    archiveAssets: {
      "win32-x64": "paperforge-fetch-windows-x64.zip",
      "darwin-arm64": "paperforge-fetch-macos-arm64.tar.gz",
      "darwin-x64": "paperforge-fetch-macos-x64.tar.gz",
      "linux-x64": "paperforge-fetch-linux-x64.tar.gz",
    },
  },
  "paperforge-trans": {
    name: "paperforge-trans",
    repo: "LLLin000/PaperForge-trans",
    defaultTag: "v0.4.4",
    assetPrefix: "PaperForge-trans",
    stableFilenameBase: "paperforge-trans",
    metaFilename: ".trans-meta.json",
    checksumFilename: "SHA256SUMS.txt",
    maxBinaryBytes: MAX_COMPANION_ARCHIVE_BYTES,
    envOverride: "PAPERFORGE_TRANS_BIN",
    archive: "zip",
    archiveAssets: {
      "win32-x64": "PaperForge-trans-{tag}-windows-x86_64.zip",
      "darwin-arm64": "PaperForge-trans-{tag}-macos-aarch64.zip",
      "darwin-x64": "PaperForge-trans-{tag}-macos-x86_64.zip",
      "linux-x64": "PaperForge-trans-{tag}-linux-x86_64.zip",
    },
    bundleSubdirs: ["fonts"],
    bundleRootFiles: ["libpdfium.so", "libpdfium.dylib", "pdfium.dll"],
  },
};

export const COMPANION_BINARY_NAMES: readonly CompanionBinaryName[] = [
  "paperforge-embed",
  "paperforge-ocr-rs",
  "paperforge-fetch",
  "paperforge-trans",
];

export interface CompanionBinaryMeta {
  tag: string;
  sha256: string;
  binaryPath: string;
  archiveSha256?: string;
  checkedAt?: number;
}

export type CompanionLogger = (
  level: "info" | "warn" | "error",
  message: string
) => void;

const defaultLogger: CompanionLogger = (level, message) => {
  if (level === "error") {
    console.error(`[paperforge] ${message}`);
  } else if (level === "warn") {
    console.warn(`[paperforge] ${message}`);
  }
};

const _lastCompanionErrors = new Map<CompanionBinaryName, string>();

/**
 * Return the most recent actionable diagnostic message for a companion binary
 * install attempt (e.g. unsupported architecture), or `null` when healthy.
 */
export function getLastCompanionBinaryError(
  name: CompanionBinaryName
): string | null {
  return _lastCompanionErrors.get(name) ?? null;
}

/**
 * Diagnose whether a companion binary has a published release asset for the
 * given `(platform, arch)`. Returns `null` when supported, or an actionable
 * `"Unsupported architecture (<platform>-<arch>) for <name>"` message.
 */
export function diagnoseCompanionBinaryTarget(
  name: CompanionBinaryName,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  tag?: string
): string | null {
  const spec = COMPANION_BINARY_SPECS[name];
  if (!spec) {
    return `Unknown companion binary '${String(name)}'`;
  }
  if (companionBinaryAssetName(name, platform, arch, tag)) {
    return null;
  }
  const supported = spec.archiveAssets
    ? Object.keys(spec.archiveAssets).join(", ")
    : "win32-x64, win32-arm64, darwin-arm64, darwin-x64, linux-x64, linux-arm64";
  return `Unsupported architecture (${platform}-${arch}) for ${name}. Supported targets: ${supported}.`;
}

export function companionBinDir(
  home?: string,
  platform: NodeJS.Platform = process.platform
): string {
  return path.dirname(managedNativeDaemonPath(home, platform));
}

export function companionBinaryAssetName(
  name: CompanionBinaryName,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  tag?: string
): string | null {
  const spec = COMPANION_BINARY_SPECS[name];
  if (!spec) return null;
  if (spec.archiveAssets) {
    const template = spec.archiveAssets[`${platform}-${arch}`];
    if (!template) return null;
    const resolvedTag = normalizeCompanionTag(tag ?? spec.defaultTag);
    return template.replace(/\{tag\}/g, resolvedTag);
  }
  const triple = nativeDaemonTargetTriple(platform, arch);
  if (!triple) return null;
  const resolvedTriple =
    platform === "linux"
      ? triple.replace(/-(musl|gnu)$/, `-${spec.linuxLibc ?? "musl"}`)
      : triple;
  const ext = platform === "win32" ? ".exe" : "";
  return `${spec.assetPrefix}-${resolvedTriple}${ext}`;
}

function assetArchiveKind(
  assetName: string,
  spec: CompanionBinarySpec
): "zip" | "tar.gz" | null {
  const lower = assetName.toLowerCase();
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "tar.gz";
  if (lower.endsWith(".zip")) return "zip";
  return spec.archive ?? null;
}

export function managedCompanionBinaryPath(
  name: CompanionBinaryName,
  home?: string,
  platform: NodeJS.Platform = process.platform
): string {
  const spec = COMPANION_BINARY_SPECS[name];
  const ext = platform === "win32" ? ".exe" : "";
  return path.join(
    companionBinDir(home, platform),
    `${spec.stableFilenameBase}${ext}`
  );
}

export function companionBinaryMetaFile(
  name: CompanionBinaryName,
  home?: string,
  platform: NodeJS.Platform = process.platform
): string {
  const spec = COMPANION_BINARY_SPECS[name];
  return path.join(companionBinDir(home, platform), spec.metaFilename);
}

export function readCompanionBinaryMeta(
  name: CompanionBinaryName,
  home?: string,
  platform: NodeJS.Platform = process.platform
): CompanionBinaryMeta | null {
  try {
    const raw = fs.readFileSync(
      companionBinaryMetaFile(name, home, platform),
      "utf-8"
    );
    const parsed = JSON.parse(raw) as Partial<CompanionBinaryMeta>;
    if (
      typeof parsed?.tag === "string" &&
      typeof parsed?.sha256 === "string" &&
      typeof parsed?.binaryPath === "string"
    ) {
      return {
        tag: parsed.tag.trim(),
        sha256: parsed.sha256.trim().toLowerCase(),
        binaryPath: parsed.binaryPath,
        ...(typeof parsed.archiveSha256 === "string"
          ? { archiveSha256: parsed.archiveSha256.trim().toLowerCase() }
          : {}),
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

function writeMetaAtomic(metaFile: string, meta: CompanionBinaryMeta): void {
  const tmp = `${metaFile}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(meta, null, 2), "utf-8");
    fs.renameSync(tmp, metaFile);
  } finally {
    unlinkQuiet(tmp);
  }
}

function normalizeCompanionTag(raw: string): string {
  return String(raw || "").trim();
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

export function sweepStaleCompanionTempFiles(
  home?: string,
  maxAgeMs = 60 * 60 * 1000,
  platform: NodeJS.Platform = process.platform
): number {
  const dir = companionBinDir(home, platform);
  const cutoff = Date.now() - Math.max(0, maxAgeMs);
  let removed = 0;
  try {
    for (const entry of fs.readdirSync(dir)) {
      const lower = entry.toLowerCase();
      const isStaleTmp = entry.startsWith(".") && lower.endsWith(".tmp");
      const isStaleOld = lower.endsWith(".old");
      if (!isStaleTmp && !isStaleOld) continue;
      const full = path.join(dir, entry);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && st.mtimeMs < cutoff) {
          fs.unlinkSync(full);
          removed++;
        }
      } catch {
        // Ignore locked or vanishing files
      }
    }
  } catch {
    // Missing bin dir is fine
  }
  return removed;
}

/**
 * Stream an HTTPS URL directly to a local file while computing SHA-256 on the
 * fly. Preserves HTTPS-only, proxy tunneling, redirect limits, and byte caps
 * without buffering large archives in RAM.
 */
export async function httpsDownloadToFile(
  url: string,
  destFile: string,
  maxBytes: number = MAX_COMPANION_ARCHIVE_BYTES,
  redirectsLeft = 5,
  timeoutMs = ARCHIVE_DOWNLOAD_TIMEOUT_MS,
  env: Record<string, string | undefined> = process.env
): Promise<string> {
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
    let settled = false;
    const fail = (err: unknown, ws?: fs.WriteStream) => {
      if (settled) return;
      settled = true;
      tunnelSocket?.destroy();
      const rejectErr = err instanceof Error ? err : new Error(String(err));
      if (!ws || ws.closed) {
        unlinkQuiet(destFile);
        reject(rejectErr);
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(guard);
        unlinkQuiet(destFile);
        reject(rejectErr);
      };
      const guard = setTimeout(finish, 500);
      ws.once("close", finish);
      try {
        ws.destroy();
      } catch {
        finish();
      }
    };

    const reqOpts: https.RequestOptions = tunnelSocket
      ? {
          hostname: parsedUrl.hostname,
          port: targetPort,
          path: parsedUrl.pathname + parsedUrl.search,
          headers: {
            Host: parsedUrl.host,
            "User-Agent": "PaperForge-Obsidian-Plugin/2.1",
          },
          agent: false,
          createConnection: () => tunnelSocket,
          timeout: timeoutMs,
        }
      : {
          headers: { "User-Agent": "PaperForge-Obsidian-Plugin/2.1" },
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
          fail(new Error("Too many redirects"));
          return;
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(res.headers.location, parsedUrl);
        } catch {
          fail(new Error("Invalid redirect URL"));
          return;
        }
        if (nextUrl.protocol !== "https:") {
          fail(new Error(`Refusing non-HTTPS redirect to ${nextUrl.protocol}`));
          return;
        }
        settled = true;
        httpsDownloadToFile(
          nextUrl.toString(),
          destFile,
          maxBytes,
          redirectsLeft - 1,
          timeoutMs,
          env
        ).then(resolve, reject);
        return;
      }
      if (code !== 200) {
        res.resume();
        fail(new Error(`HTTP ${code} for ${parsedUrl.toString()}`));
        return;
      }
      const contentLen = Number(res.headers["content-length"]);
      if (Number.isFinite(contentLen) && contentLen > maxBytes) {
        res.destroy();
        fail(
          new Error(
            `Response size ${contentLen} exceeds maximum allowed ${maxBytes} bytes`
          )
        );
        return;
      }

      const hash = crypto.createHash("sha256");
      let totalBytes = 0;
      const ws = fs.createWriteStream(destFile, { mode: 0o600 });

      ws.on("error", (err) => {
        res.destroy();
        fail(err, ws);
      });
      res.on("error", (err) => fail(err, ws));
      res.on("data", (chunk: Buffer) => {
        if (settled) return;
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          res.destroy();
          fail(
            new Error(`Response exceeded maximum allowed ${maxBytes} bytes`),
            ws
          );
          return;
        }
        hash.update(chunk);
        if (!ws.write(chunk)) {
          res.pause();
          ws.once("drain", () => {
            if (!settled) res.resume();
          });
        }
      });
      res.on("end", () => {
        if (settled) return;
        if (totalBytes === 0) {
          fail(new Error(`Empty payload from ${parsedUrl.toString()}`), ws);
          return;
        }
        ws.end(() => {
          if (settled) return;
          settled = true;
          tunnelSocket?.destroy();
          resolve(hash.digest("hex").toLowerCase());
        });
      });
    };

    const req = tunnelSocket
      ? https.request(reqOpts, handleResponse)
      : https.get(parsedUrl.toString(), reqOpts, handleResponse);
    req.on("timeout", () => {
      req.destroy(
        new Error(
          `Request timed out after ${timeoutMs}ms for ${parsedUrl.toString()}`
        )
      );
    });
    req.on("error", (err) => fail(err));
    if (tunnelSocket) req.end();
  });
}

function sanitizeArchiveEntryPath(raw: string): string | null {
  const normalized = raw.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized.startsWith("/") || normalized.includes("\0")) {
    return null;
  }
  if (/^[a-zA-Z]:/.test(normalized)) return null;
  const parts = normalized.split("/").filter((p) => p.length > 0 && p !== ".");
  if (parts.length === 0 || parts.some((p) => p === "..")) return null;
  return parts.join("/");
}

function matchBundleSubdirRel(
  cleanPath: string,
  bundleSubdirs: readonly string[]
): { subdir: string; relPath: string } | null {
  if (!bundleSubdirs.length) return null;
  const parts = cleanPath.split("/");
  if (parts.length < 2) return null;
  for (const sub of bundleSubdirs) {
    const subLower = sub.toLowerCase();
    for (let i = 0; i < parts.length - 1; i++) {
      if (parts[i].toLowerCase() === subLower) {
        const relParts = parts.slice(i + 1);
        if (relParts.length > 0 && relParts.every((p) => p && p !== "..")) {
          return { subdir: sub, relPath: relParts.join("/") };
        }
      }
    }
  }
  return null;
}

function matchBundleRootFile(
  cleanPath: string,
  bundleRootFiles: readonly string[]
): string | null {
  if (!bundleRootFiles.length) return null;
  const base = path.posix.basename(cleanPath);
  if (!base || base === "." || base === "..") return null;
  const baseLower = base.toLowerCase();
  for (const candidate of bundleRootFiles) {
    if (candidate.toLowerCase() === baseLower) {
      return candidate;
    }
  }
  return null;
}

function isSharedLibBasename(cleanPath: string): boolean {
  const lower = path.posix.basename(cleanPath).toLowerCase();
  return lower.endsWith(".so") || lower.endsWith(".dylib");
}

function applyExecutablePerms(filePath: string, plat: NodeJS.Platform): void {
  if (plat === "win32") return;
  try {
    fs.chmodSync(filePath, 0o755);
  } catch {
    ensureExecutableMode(filePath, plat);
  }
}

function readExactFromFd(fd: number, offset: number, length: number): Buffer {
  const buf = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const n = fs.readSync(fd, buf, read, length - read, offset + read);
    if (n === 0) {
      throw new Error("Unexpected EOF while reading archive");
    }
    read += n;
  }
  return buf;
}

/**
 * Pure Node.js `.zip` extractor using fd-based slice reads (bounded RAM,
 * zero `child_process`). Extracts only the target executable, optional
 * `bundleSubdirs` (e.g. `fonts/`), and optional `bundleRootFiles` (e.g.
 * `libpdfium.so`) atomically into `binDir`.
 */
function extractCompanionZip(
  archivePath: string,
  targetExeName: string,
  destExePath: string,
  bundleSubdirs: readonly string[],
  binDir: string,
  plat: NodeJS.Platform,
  bundleRootFiles: readonly string[] = []
): string {
  const targetLower = targetExeName.toLowerCase();
  const fd = fs.openSync(archivePath, "r");
  let stagedExeTmp: string | null = null;
  const extractedRootDepth = new Map<string, number>();
  try {
    const fileSize = fs.fstatSync(fd).size;
    if (fileSize < 22) throw new Error("ZIP archive is truncated");
    const tailLen = Math.min(fileSize, 65557);
    const tail = readExactFromFd(fd, fileSize - tailLen, tailLen);
    let eocdOffsetInTail = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        const commentLen = tail.readUInt16LE(i + 20);
        if (i + 22 + commentLen === tail.length) {
          eocdOffsetInTail = i;
          break;
        }
      }
    }
    if (eocdOffsetInTail < 0) {
      throw new Error("ZIP end-of-central-directory record not found");
    }
    const cdSize = tail.readUInt32LE(eocdOffsetInTail + 12);
    const cdOffset = tail.readUInt32LE(eocdOffsetInTail + 16);
    const totalEntries = tail.readUInt16LE(eocdOffsetInTail + 10);
    if (cdOffset + cdSize > fileSize) {
      throw new Error("ZIP central directory exceeds file size");
    }
    const cd = readExactFromFd(fd, cdOffset, cdSize);
    let pos = 0;
    let totalExtracted = 0;

    fs.mkdirSync(binDir, { recursive: true });
    for (let idx = 0; idx < totalEntries; idx++) {
      if (pos + 46 > cd.length || cd.readUInt32LE(pos) !== 0x02014b50) {
        throw new Error("Corrupt ZIP central directory entry");
      }
      const method = cd.readUInt16LE(pos + 10);
      const compSize = cd.readUInt32LE(pos + 20);
      const uncompSize = cd.readUInt32LE(pos + 24);
      const fnameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      const extAttrs = cd.readUInt32LE(pos + 38);
      const localOffset = cd.readUInt32LE(pos + 42);
      const rawName = cd
        .subarray(pos + 46, pos + 46 + fnameLen)
        .toString("utf-8");
      pos += 46 + fnameLen + extraLen + commentLen;

      if (rawName.endsWith("/")) continue;
      // Skip Unix symlinks (S_IFLNK = 0o120000)
      if (((extAttrs >>> 16) & 0o170000) === 0o120000) continue;

      const clean = sanitizeArchiveEntryPath(rawName);
      if (!clean) continue;

      const isTargetExe =
        path.posix.basename(clean).toLowerCase() === targetLower &&
        !stagedExeTmp;
      const rootFileMatch = isTargetExe
        ? null
        : matchBundleRootFile(clean, bundleRootFiles);
      const rootDepth = clean.split("/").length;
      const shouldExtractRoot =
        rootFileMatch !== null &&
        (!extractedRootDepth.has(rootFileMatch) ||
          rootDepth < extractedRootDepth.get(rootFileMatch)!);
      const bundleMatch =
        isTargetExe || rootFileMatch
          ? null
          : matchBundleSubdirRel(clean, bundleSubdirs);
      if (!isTargetExe && !shouldExtractRoot && !bundleMatch) continue;

      if (uncompSize > MAX_EXTRACTED_FILE_BYTES) {
        throw new Error(`Archive entry ${clean} exceeds maximum allowed size`);
      }
      if (totalExtracted + uncompSize > MAX_EXTRACTED_TOTAL_BYTES) {
        throw new Error("Archive extraction exceeds total allowed size");
      }
      if (localOffset + 30 > fileSize) {
        throw new Error("ZIP local header offset out of bounds");
      }
      const lh = readExactFromFd(fd, localOffset, 30);
      if (lh.readUInt32LE(0) !== 0x04034b50) {
        throw new Error("Corrupt ZIP local file header");
      }
      const lhNameLen = lh.readUInt16LE(26);
      const lhExtraLen = lh.readUInt16LE(28);
      const dataOffset = localOffset + 30 + lhNameLen + lhExtraLen;
      if (dataOffset + compSize > fileSize) {
        throw new Error(`ZIP entry ${clean} data out of bounds`);
      }
      const compBuf = readExactFromFd(fd, dataOffset, compSize);
      let outBuf: Buffer;
      if (method === 0) {
        outBuf = compBuf;
      } else if (method === 8) {
        outBuf = zlib.inflateRawSync(compBuf, {
          maxOutputLength: MAX_EXTRACTED_FILE_BYTES,
        });
      } else {
        throw new Error(
          `Unsupported ZIP compression method ${method} for ${clean}`
        );
      }
      totalExtracted += outBuf.length;
      if (totalExtracted > MAX_EXTRACTED_TOTAL_BYTES) {
        throw new Error("Archive extraction exceeds total allowed size");
      }

      const preserveExec =
        plat !== "win32" &&
        (((extAttrs >>> 16) & 0o111) !== 0 || isSharedLibBasename(clean));

      if (isTargetExe) {
        stagedExeTmp = `${destExePath}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(stagedExeTmp, outBuf, { mode: 0o755 });
        applyExecutablePerms(stagedExeTmp, plat);
      } else if (shouldExtractRoot && rootFileMatch) {
        const destRoot = path.join(binDir, rootFileMatch);
        const tmpRoot = `${destRoot}.${process.pid}.${Date.now()}.tmp`;
        try {
          fs.writeFileSync(
            tmpRoot,
            outBuf,
            preserveExec ? { mode: 0o755 } : undefined
          );
          if (preserveExec) applyExecutablePerms(tmpRoot, plat);
          replaceFileAtomicWithRetry(tmpRoot, destRoot);
          if (preserveExec) applyExecutablePerms(destRoot, plat);
          extractedRootDepth.set(rootFileMatch, rootDepth);
        } finally {
          unlinkQuiet(tmpRoot);
        }
      } else if (bundleMatch) {
        const destBundle = path.join(
          binDir,
          bundleMatch.subdir,
          ...bundleMatch.relPath.split("/")
        );
        fs.mkdirSync(path.dirname(destBundle), { recursive: true });
        const tmpBundle = `${destBundle}.${process.pid}.${Date.now()}.tmp`;
        try {
          fs.writeFileSync(
            tmpBundle,
            outBuf,
            preserveExec ? { mode: 0o755 } : undefined
          );
          if (preserveExec) applyExecutablePerms(tmpBundle, plat);
          replaceFileAtomicWithRetry(tmpBundle, destBundle);
          if (preserveExec) applyExecutablePerms(destBundle, plat);
        } finally {
          unlinkQuiet(tmpBundle);
        }
      }
    }

    if (!stagedExeTmp) {
      throw new Error(
        `Executable '${targetExeName}' not found inside ZIP archive`
      );
    }
    replaceFileAtomicWithRetry(stagedExeTmp, destExePath);
    stagedExeTmp = null;
    applyExecutablePerms(destExePath, plat);
    return destExePath;
  } finally {
    unlinkQuiet(stagedExeTmp);
    fs.closeSync(fd);
  }
}

function readTarString(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const nul = slice.indexOf(0);
  return slice
    .subarray(0, nul >= 0 ? nul : len)
    .toString("utf-8")
    .trim();
}

function readTarOctal(buf: Buffer, start: number, len: number): number {
  const s = readTarString(buf, start, len);
  if (!s) return 0;
  const n = parseInt(s, 8);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/**
 * Pure Node.js streaming `.tar.gz` extractor (bounded RAM, zero
 * `child_process`). Extracts only the target executable, optional
 * `bundleSubdirs`, and optional `bundleRootFiles` atomically into `binDir`.
 */
async function extractCompanionTarGz(
  archivePath: string,
  targetExeName: string,
  destExePath: string,
  bundleSubdirs: readonly string[],
  binDir: string,
  plat: NodeJS.Platform,
  bundleRootFiles: readonly string[] = []
): Promise<string> {
  const targetLower = targetExeName.toLowerCase();
  fs.mkdirSync(binDir, { recursive: true });
  let stagedExeTmp: string | null = null;
  let totalExtracted = 0;
  const extractedRootDepth = new Map<string, number>();

  try {
    await new Promise<void>((resolve, reject) => {
      const rs = fs.createReadStream(archivePath);
      const gunzip = zlib.createGunzip();
      let buf: Buffer = Buffer.alloc(0);
      let state: "header" | "body" | "skip" | "done" = "header";
      let entryRemaining = 0;
      let entryPad = 0;
      let activeType: "exe" | "bundle" | "longname" | null = null;
      let activeChunks: Buffer[] = [];
      let activeTargetPath = "";
      let activeTmpPath = "";
      let activePreserveExec = false;
      let pendingLongName: string | null = null;
      let failed = false;

      const fail = (err: unknown) => {
        if (failed) return;
        failed = true;
        rs.destroy();
        gunzip.destroy();
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      const finishEntry = () => {
        if (activeType === "longname") {
          pendingLongName = Buffer.concat(activeChunks)
            .toString("utf-8")
            .replace(/\0+$/, "");
        } else if (activeType === "exe" && activeTmpPath) {
          fs.writeFileSync(activeTmpPath, Buffer.concat(activeChunks), {
            mode: 0o755,
          });
          applyExecutablePerms(activeTmpPath, plat);
          stagedExeTmp = activeTmpPath;
        } else if (
          activeType === "bundle" &&
          activeTargetPath &&
          activeTmpPath
        ) {
          fs.mkdirSync(path.dirname(activeTargetPath), { recursive: true });
          try {
            fs.writeFileSync(
              activeTmpPath,
              Buffer.concat(activeChunks),
              activePreserveExec ? { mode: 0o755 } : undefined
            );
            if (activePreserveExec) applyExecutablePerms(activeTmpPath, plat);
            replaceFileAtomicWithRetry(activeTmpPath, activeTargetPath);
            if (activePreserveExec)
              applyExecutablePerms(activeTargetPath, plat);
          } finally {
            unlinkQuiet(activeTmpPath);
          }
        }
        activeType = null;
        activeChunks = [];
        activeTargetPath = "";
        activeTmpPath = "";
        activePreserveExec = false;
      };

      const processBuffer = () => {
        while (!failed && state !== "done") {
          if (state === "header") {
            if (buf.length < 512) return;
            const hdr = buf.subarray(0, 512);
            buf = buf.subarray(512);
            if (hdr.every((b) => b === 0)) {
              state = "done";
              return;
            }
            const namePart = readTarString(hdr, 0, 100);
            const prefix = readTarString(hdr, 345, 155);
            const mode = readTarOctal(hdr, 100, 8);
            const size = readTarOctal(hdr, 124, 12);
            const typeFlag = String.fromCharCode(hdr[156] || 48);
            const fullRaw =
              pendingLongName ?? (prefix ? `${prefix}/${namePart}` : namePart);
            pendingLongName = null;
            entryRemaining = size;
            entryPad = (512 - (size % 512)) % 512;

            if (typeFlag === "L") {
              activeType = "longname";
              activeChunks = [];
              state = size > 0 ? "body" : "skip";
            } else if (typeFlag === "0" || typeFlag === "\0") {
              const clean = sanitizeArchiveEntryPath(fullRaw);
              const isTargetExe =
                Boolean(clean) &&
                !stagedExeTmp &&
                path.posix.basename(clean!).toLowerCase() === targetLower;
              const rootFileMatch =
                clean && !isTargetExe
                  ? matchBundleRootFile(clean, bundleRootFiles)
                  : null;
              const rootDepth = clean ? clean.split("/").length : 0;
              const shouldExtractRoot =
                rootFileMatch !== null &&
                (!extractedRootDepth.has(rootFileMatch) ||
                  rootDepth < extractedRootDepth.get(rootFileMatch)!);
              const bundleMatch =
                clean && !isTargetExe && !rootFileMatch
                  ? matchBundleSubdirRel(clean, bundleSubdirs)
                  : null;
              if (isTargetExe || shouldExtractRoot || bundleMatch) {
                if (size > MAX_EXTRACTED_FILE_BYTES) {
                  fail(
                    new Error(`Archive entry ${clean} exceeds maximum size`)
                  );
                  return;
                }
                if (totalExtracted + size > MAX_EXTRACTED_TOTAL_BYTES) {
                  fail(new Error("Archive extraction exceeds total size cap"));
                  return;
                }
                totalExtracted += size;
                activeChunks = [];
                activePreserveExec =
                  plat !== "win32" &&
                  ((mode & 0o111) !== 0 ||
                    (Boolean(clean) && isSharedLibBasename(clean!)));
                if (isTargetExe) {
                  activeType = "exe";
                  activeTmpPath = `${destExePath}.${process.pid}.${Date.now()}.tmp`;
                } else if (shouldExtractRoot && rootFileMatch) {
                  activeType = "bundle";
                  activeTargetPath = path.join(binDir, rootFileMatch);
                  activeTmpPath = `${activeTargetPath}.${process.pid}.${Date.now()}.tmp`;
                  extractedRootDepth.set(rootFileMatch, rootDepth);
                } else if (bundleMatch) {
                  activeType = "bundle";
                  activeTargetPath = path.join(
                    binDir,
                    bundleMatch.subdir,
                    ...bundleMatch.relPath.split("/")
                  );
                  activeTmpPath = `${activeTargetPath}.${process.pid}.${Date.now()}.tmp`;
                }
                state = size > 0 ? "body" : "skip";
                if (size === 0) finishEntry();
              } else {
                activeType = null;
                state = size > 0 ? "skip" : "header";
              }
            } else {
              activeType = null;
              state = size > 0 ? "skip" : "header";
            }
          } else if (state === "body") {
            if (buf.length === 0) return;
            const take = Math.min(buf.length, entryRemaining);
            activeChunks.push(Buffer.from(buf.subarray(0, take)));
            buf = buf.subarray(take);
            entryRemaining -= take;
            if (entryRemaining === 0) {
              finishEntry();
              entryRemaining = entryPad;
              entryPad = 0;
              state = entryRemaining > 0 ? "skip" : "header";
            }
          } else if (state === "skip") {
            if (entryRemaining === 0) {
              state = "header";
              continue;
            }
            if (buf.length === 0) return;
            const take = Math.min(buf.length, entryRemaining + entryPad);
            buf = buf.subarray(take);
            if (take <= entryRemaining) {
              entryRemaining -= take;
            } else {
              entryPad -= take - entryRemaining;
              entryRemaining = 0;
            }
            if (entryRemaining === 0 && entryPad === 0) {
              state = "header";
            }
          }
        }
      };

      rs.on("error", fail);
      gunzip.on("error", fail);
      gunzip.on("data", (chunk: Buffer) => {
        buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
        try {
          processBuffer();
        } catch (err) {
          fail(err);
        }
      });
      gunzip.on("end", () => {
        if (!failed) resolve();
      });
      rs.pipe(gunzip);
    });

    if (!stagedExeTmp) {
      throw new Error(
        `Executable '${targetExeName}' not found inside tar.gz archive`
      );
    }
    replaceFileAtomicWithRetry(stagedExeTmp, destExePath);
    stagedExeTmp = null;
    ensureExecutableMode(destExePath, plat);
    return destExePath;
  } finally {
    unlinkQuiet(stagedExeTmp);
  }
}

export interface LocateCompanionBinaryOptions {
  home?: string;
  platform?: NodeJS.Platform;
  explicitPath?: string | null;
  env?: Record<string, string | undefined>;
}

/**
 * Locate an installed companion Rust binary on disk without performing any
 * network access. Checks explicit override, environment override, and the
 * managed sibling path inside `~/.paperforge/bin/`.
 */
export function locateCompanionBinary(
  name: CompanionBinaryName,
  opts: LocateCompanionBinaryOptions = {}
): string | null {
  const spec = COMPANION_BINARY_SPECS[name];
  if (!spec) return null;
  const plat = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;

  const candidates: string[] = [];
  if (opts.explicitPath) candidates.push(opts.explicitPath);
  const envPath = env[spec.envOverride]?.trim();
  if (envPath) candidates.push(envPath);
  if (opts.home !== "") {
    candidates.push(managedCompanionBinaryPath(name, opts.home, plat));
  }

  for (const cand of candidates) {
    try {
      if (cand && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        if (fs.statSync(cand).size > 0) {
          ensureExecutableMode(cand, plat);
          return cand;
        }
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

export interface EnsureCompanionBinaryOptions {
  home?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  tag?: string;
  useRemoteTtl?: boolean;
  forceCheck?: boolean;
  /** General buffer fetcher (used for checksums + payloads in tests/small files). */
  fetchBuffer?: (url: string) => Promise<Buffer>;
  /** Optional dedicated checksum manifest fetcher (e.g. Obsidian `requestUrl`). */
  fetchChecksumBuffer?: (url: string) => Promise<Buffer>;
  /** Optional streaming downloader returning SHA-256 hex of the written temp file. */
  downloadToFile?: (
    url: string,
    destFile: string,
    maxBytes: number
  ) => Promise<string>;
  logger?: CompanionLogger;
  /** Optional callback receiving actionable diagnostic messages (e.g. unsupported architecture). */
  onDiagnostic?: (message: string) => void;
}

function platformBundleRootCandidates(
  bundleRootFiles: readonly string[],
  plat: NodeJS.Platform
): string[] {
  if (!bundleRootFiles.length) return [];
  const ext = plat === "win32" ? ".dll" : plat === "darwin" ? ".dylib" : ".so";
  const matched = bundleRootFiles.filter((f) => f.toLowerCase().endsWith(ext));
  return matched.length > 0 ? matched : [...bundleRootFiles];
}

function hasRequiredBundleAssets(
  binDir: string,
  spec: CompanionBinarySpec,
  plat: NodeJS.Platform
): boolean {
  for (const sub of spec.bundleSubdirs ?? []) {
    const dir = path.join(binDir, sub);
    try {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
        return false;
      }
      if (fs.readdirSync(dir).length === 0) {
        return false;
      }
    } catch {
      return false;
    }
  }
  const rootCandidates = platformBundleRootCandidates(
    spec.bundleRootFiles ?? [],
    plat
  );
  if (rootCandidates.length > 0) {
    const ok = rootCandidates.some((name) => {
      const full = path.join(binDir, name);
      try {
        return fs.existsSync(full) && fs.statSync(full).size > 0;
      } catch {
        return false;
      }
    });
    if (!ok) return false;
  }
  return true;
}

/**
 * Ensure a pinned companion Rust binary is installed in `~/.paperforge/bin/`
 * right next to `paperforge-daemon`, verified via SHA-256 against the official
 * `github.com` release checksum manifest, and swapped atomically.
 *
 * Never throws; returns the verified binary path on disk or `null` if unavailable.
 */
export async function ensureCompanionBinary(
  name: CompanionBinaryName,
  opts: EnsureCompanionBinaryOptions = {}
): Promise<string | null> {
  const log = opts.logger ?? defaultLogger;
  const spec = COMPANION_BINARY_SPECS[name];
  if (!spec) {
    log("warn", `companion-bins: unknown binary '${String(name)}'`);
    return null;
  }
  _lastCompanionErrors.delete(name);
  const recordDiagnostic = (msg: string) => {
    _lastCompanionErrors.set(name, msg);
    try {
      opts.onDiagnostic?.(msg);
    } catch {
      // Isolate callback errors
    }
    log("warn", `companion-bins: ${msg}`);
  };

  if (process.env.PAPERFORGE_DISABLE_COMPANION_DOWNLOAD === "1") {
    return locateCompanionBinary(name, {
      home: opts.home,
      platform: opts.platform,
    });
  }

  const plat = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const home = opts.home;
  sweepStaleCompanionTempFiles(home, undefined, plat);
  const destPath = managedCompanionBinaryPath(name, home, plat);
  const binDir = path.dirname(destPath);
  const targetExeName = path.basename(destPath);
  const metaFile = companionBinaryMetaFile(name, home, plat);
  const wantTag = normalizeCompanionTag(opts.tag ?? spec.defaultTag);
  const assetName = companionBinaryAssetName(name, plat, arch, wantTag);
  const archiveKind = assetName ? assetArchiveKind(assetName, spec) : null;
  const checksumFile = spec.checksumFilename ?? "checksums.txt";

  let existingPath: string | null = null;
  let installedSha: string | null = null;
  const meta = readCompanionBinaryMeta(name, home, plat);

  try {
    if (fs.existsSync(destPath) && fs.statSync(destPath).isFile()) {
      const st = fs.statSync(destPath);
      if (st.size > 0) {
        ensureExecutableMode(destPath, plat);
        existingPath = destPath;
        installedSha = await sha256FileAsync(destPath);
      }
    }
  } catch {
    existingPath = null;
    installedSha = null;
  }

  const existingCorrupted = Boolean(
    meta &&
    existingPath &&
    (!isValidSha256Hex(meta.sha256) ||
      !installedSha ||
      installedSha !== meta.sha256.toLowerCase())
  );
  const bundleAssetsIntact = hasRequiredBundleAssets(binDir, spec, plat);

  // Zero-network fast path when tag + SHA-256 + bundle assets match and TTL is fresh.
  if (
    !opts.forceCheck &&
    (!opts.fetchBuffer || opts.useRemoteTtl === true) &&
    existingPath &&
    !existingCorrupted &&
    bundleAssetsIntact &&
    meta &&
    meta.tag === wantTag &&
    installedSha &&
    installedSha === meta.sha256 &&
    typeof meta.checkedAt === "number" &&
    Date.now() - meta.checkedAt < REMOTE_CHECKSUM_TTL_MS
  ) {
    return existingPath;
  }

  if (!assetName || !wantTag) {
    const diag =
      diagnoseCompanionBinaryTarget(name, plat, arch, wantTag) ??
      `Unsupported architecture (${plat}-${arch}) for ${name}`;
    recordDiagnostic(diag);
    return existingCorrupted ? null : existingPath;
  }

  const checksumFetcher =
    opts.fetchChecksumBuffer ??
    opts.fetchBuffer ??
    ((u: string) => httpsGetBuffer(u, 5, 10000, MAX_CHECKSUMS_BYTES));

  const baseRelease = `https://github.com/${spec.repo}/releases/download/${wantTag}`;
  const cnMirrors = [
    `https://ghfast.top/${baseRelease}`,
    `https://gh-proxy.com/${baseRelease}`,
  ];
  const bases = preferCnGithubMirrors()
    ? [...cnMirrors, baseRelease]
    : [baseRelease, ...cnMirrors];

  // PF-SEC-001: Authoritative checksum manifest MUST be fetched ONLY from
  // official github.com (never from third-party mirrors), failing closed.
  let expectedSha: string | null = null;
  try {
    const checksumBuf = await checksumFetcher(`${baseRelease}/${checksumFile}`);
    expectedSha = parseChecksumForAsset(
      checksumBuf.toString("utf-8"),
      assetName
    );
    if (!expectedSha) {
      recordDiagnostic(
        `${assetName} missing from ${spec.repo} ${wantTag} ${checksumFile}`
      );
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    recordDiagnostic(`checksum fetch failed for ${name} (${wantTag}): ${msg}`);
    expectedSha = null;
  }

  if (!expectedSha) {
    return existingCorrupted ? null : existingPath;
  }

  // Content-addressed short-circuit: skip download when live bytes and bundle
  // sibling assets match the official published SHA-256.
  const matchedExisting = archiveKind
    ? meta?.archiveSha256 === expectedSha &&
      installedSha &&
      installedSha === meta.sha256
    : installedSha && installedSha === expectedSha;
  if (
    existingPath &&
    matchedExisting &&
    bundleAssetsIntact &&
    meta?.tag === wantTag
  ) {
    try {
      writeMetaAtomic(metaFile, {
        tag: wantTag,
        sha256: installedSha!,
        ...(archiveKind ? { archiveSha256: expectedSha } : {}),
        binaryPath: destPath,
        checkedAt: Date.now(),
      });
    } catch {
      // Best-effort TTL timestamp refresh
    }
    return existingPath;
  }

  for (const base of bases) {
    let tmpPath: string | null = null;
    try {
      fs.mkdirSync(binDir, { recursive: true });
      const url = `${base}/${assetName}`;

      if (archiveKind) {
        tmpPath = path.join(
          binDir,
          `.${spec.stableFilenameBase}-${process.pid}-${Date.now()}.${archiveKind === "tar.gz" ? "tar.gz" : "zip"}.tmp`
        );
        let actualArchiveSha: string;
        if (opts.downloadToFile) {
          actualArchiveSha = (
            await opts.downloadToFile(url, tmpPath, spec.maxBinaryBytes)
          ).toLowerCase();
        } else if (opts.fetchBuffer) {
          const archBuf = await opts.fetchBuffer(url);
          if (archBuf.length === 0) {
            recordDiagnostic(`empty archive for ${name} from ${base}`);
            continue;
          }
          if (archBuf.length > spec.maxBinaryBytes) {
            throw new Error(
              `Archive size ${archBuf.length} exceeds cap ${spec.maxBinaryBytes}`
            );
          }
          actualArchiveSha = crypto
            .createHash("sha256")
            .update(archBuf)
            .digest("hex")
            .toLowerCase();
          if (actualArchiveSha !== expectedSha) {
            recordDiagnostic(
              `SHA-256 mismatch for ${name} from ${base} (expected ${expectedSha.slice(0, 12)}, got ${actualArchiveSha.slice(0, 12)})`
            );
            continue;
          }
          fs.writeFileSync(tmpPath, archBuf, { mode: 0o600 });
        } else {
          actualArchiveSha = await httpsDownloadToFile(
            url,
            tmpPath,
            spec.maxBinaryBytes
          );
        }
        if (actualArchiveSha !== expectedSha) {
          recordDiagnostic(
            `SHA-256 mismatch for ${name} from ${base} (expected ${expectedSha.slice(0, 12)}, got ${actualArchiveSha.slice(0, 12)})`
          );
          continue;
        }

        const bundleSubdirs = spec.bundleSubdirs ?? [];
        const bundleRootFiles = spec.bundleRootFiles ?? [];
        if (archiveKind === "zip") {
          extractCompanionZip(
            tmpPath,
            targetExeName,
            destPath,
            bundleSubdirs,
            binDir,
            plat,
            bundleRootFiles
          );
        } else {
          await extractCompanionTarGz(
            tmpPath,
            targetExeName,
            destPath,
            bundleSubdirs,
            binDir,
            plat,
            bundleRootFiles
          );
        }
        unlinkQuiet(tmpPath);
        tmpPath = null;

        const exeSha = await sha256FileAsync(destPath);
        if (exeSha) {
          try {
            writeMetaAtomic(metaFile, {
              tag: wantTag,
              sha256: exeSha,
              archiveSha256: actualArchiveSha,
              binaryPath: destPath,
              checkedAt: Date.now(),
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log(
              "warn",
              `companion-bins: failed to persist metadata for ${name}: ${msg}`
            );
          }
        }
        _lastCompanionErrors.delete(name);
        return destPath;
      }

      // Raw executable path (`paperforge-embed`, `paperforge-ocr-rs`)
      const binaryFetcher =
        opts.fetchBuffer ??
        ((u: string) => httpsGetBuffer(u, 5, 30000, spec.maxBinaryBytes));
      const binBuf = await binaryFetcher(url);
      if (binBuf.length === 0) {
        recordDiagnostic(`empty payload for ${name} from ${base}`);
        continue;
      }
      const actualSha = crypto
        .createHash("sha256")
        .update(binBuf)
        .digest("hex")
        .toLowerCase();
      if (actualSha !== expectedSha) {
        recordDiagnostic(
          `SHA-256 mismatch for ${name} from ${base} (expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)})`
        );
        continue;
      }

      tmpPath = `${destPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, binBuf, { mode: 0o755 });
      ensureExecutableMode(tmpPath, plat);
      replaceFileAtomicWithRetry(tmpPath, destPath);
      tmpPath = null;
      ensureExecutableMode(destPath, plat);

      try {
        writeMetaAtomic(metaFile, {
          tag: wantTag,
          sha256: actualSha,
          binaryPath: destPath,
          checkedAt: Date.now(),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(
          "warn",
          `companion-bins: failed to persist metadata for ${name}: ${msg}`
        );
      }

      _lastCompanionErrors.delete(name);
      return destPath;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      recordDiagnostic(`download failed for ${name} from ${base}: ${msg}`);
    } finally {
      unlinkQuiet(tmpPath);
    }
  }

  return existingCorrupted ? null : existingPath;
}

/**
 * Convenience wrapper for on-demand one-click installation by short ID
 * (`"embed" | "ocr" | "fetch" | "trans"`).
 */
export async function ensureCompanionBinaryById(
  id: CompanionBinaryId,
  opts: EnsureCompanionBinaryOptions = {}
): Promise<string | null> {
  const name = COMPANION_ID_TO_NAME[id];
  if (!name) return null;
  return ensureCompanionBinary(name, opts);
}

export interface EnsureCompanionBinaryResult {
  path: string | null;
  error?: string;
}

/**
 * Structured variant of `ensureCompanionBinary` returning both the installed
 * binary path and any actionable diagnostic message (such as
 * `"Unsupported architecture (<platform>-<arch>) for <name>"`).
 */
export async function ensureCompanionBinaryDetailed(
  name: CompanionBinaryName,
  opts: EnsureCompanionBinaryOptions = {}
): Promise<EnsureCompanionBinaryResult> {
  let diag: string | undefined;
  const binPath = await ensureCompanionBinary(name, {
    ...opts,
    onDiagnostic: (msg) => {
      diag = msg;
      opts.onDiagnostic?.(msg);
    },
  });
  const recorded = diag ?? getLastCompanionBinaryError(name) ?? undefined;
  return binPath
    ? { path: binPath }
    : recorded
      ? { path: null, error: recorded }
      : { path: null };
}

export interface EnsureAllCompanionBinariesOptions extends Omit<
  EnsureCompanionBinaryOptions,
  "tag"
> {
  tags?: Partial<Record<CompanionBinaryName, string>>;
}

/**
 * Best-effort download/verification of all pinned companion Rust binaries
 * (`paperforge-embed`, `paperforge-ocr-rs`, `paperforge-fetch`, and
 * `paperforge-trans`). One failing binary never blocks or rejects the others.
 * Never throws.
 */
export async function ensureAllCompanionBinaries(
  opts: EnsureAllCompanionBinariesOptions = {}
): Promise<Record<CompanionBinaryName, string | null>> {
  const { tags, ...rest } = opts;
  sweepStaleCompanionTempFiles(rest.home, undefined, rest.platform);
  const results: Record<CompanionBinaryName, string | null> = {
    "paperforge-embed": null,
    "paperforge-ocr-rs": null,
    "paperforge-fetch": null,
    "paperforge-trans": null,
  };
  const settled = await Promise.allSettled(
    COMPANION_BINARY_NAMES.map(async (name) => ({
      name,
      binPath: await ensureCompanionBinary(name, {
        ...rest,
        tag: tags?.[name],
      }),
    }))
  );
  for (const item of settled) {
    if (item.status === "fulfilled") {
      results[item.value.name] = item.value.binPath;
    }
  }
  return results;
}

// ── Zero-Python Release Skills Bundle Consumer (GAP-PROTO-01) ───────────────

const MAX_SKILLS_ARCHIVE_BYTES = 16 * 1024 * 1024;
const MAX_SKILLS_EXTRACTED_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_SKILLS_ENTRY_BYTES = 8 * 1024 * 1024;

export interface SkillsBundleMeta {
  tag: string;
  sha256: string;
  extractedDir: string;
  fileCount: number;
  checkedAt: number;
}

export interface EnsureSkillsBundleOptions {
  home?: string;
  platform?: NodeJS.Platform;
  force?: boolean;
  proxyUrl?: string;
  fetchBuffer?: (url: string) => Promise<Buffer>;
  fetchChecksumBuffer?: (url: string) => Promise<Buffer>;
  downloadToFile?: (
    url: string,
    destFile: string,
    maxBytes: number
  ) => Promise<string>;
  logger?: CompanionLogger;
}

export interface EnsureSkillsBundleResult {
  ok: boolean;
  dir: string | null;
  downloaded: boolean;
  tag: string;
  fileCount?: number;
  errorCode?:
    | "SKILL_BUNDLE_NOT_DOWNLOADED"
    | "CHECKSUM_FAILED"
    | "EXTRACT_FAILED"
    | "INVALID_VERSION";
  error?: string;
}

/** Daemon-adjacent directory scanned by `mcp.rs::resolve_packaged_skill_source_dir`. */
export function skillsBundleDir(
  home?: string,
  platform: NodeJS.Platform = process.platform
): string {
  return path.join(companionBinDir(home, platform), "skills", "paperforge");
}

function skillsBundleMetaFile(
  home?: string,
  platform: NodeJS.Platform = process.platform
): string {
  return path.join(
    companionBinDir(home, platform),
    "skills",
    ".skills-bundle-meta.json"
  );
}

function normalizeSkillsTag(version: string): string {
  return String(version || "")
    .trim()
    .replace(/^[vV]/, "");
}

function readSkillsBundleMeta(
  home?: string,
  platform: NodeJS.Platform = process.platform
): SkillsBundleMeta | null {
  try {
    const raw = fs.readFileSync(skillsBundleMetaFile(home, platform), "utf-8");
    const parsed = JSON.parse(raw) as Partial<SkillsBundleMeta>;
    if (
      typeof parsed?.tag === "string" &&
      typeof parsed?.sha256 === "string" &&
      typeof parsed?.extractedDir === "string"
    ) {
      return {
        tag: normalizeSkillsTag(parsed.tag),
        sha256: parsed.sha256.toLowerCase(),
        extractedDir: parsed.extractedDir,
        fileCount: typeof parsed.fileCount === "number" ? parsed.fileCount : 0,
        checkedAt: typeof parsed.checkedAt === "number" ? parsed.checkedAt : 0,
      };
    }
  } catch {
    // Missing or unreadable metadata
  }
  return null;
}

function writeSkillsMetaAtomic(metaFile: string, meta: SkillsBundleMeta): void {
  fs.mkdirSync(path.dirname(metaFile), { recursive: true });
  const tmp = `${metaFile}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(meta, null, 2), "utf-8");
    replaceFileAtomicWithRetry(tmp, metaFile);
  } finally {
    unlinkQuiet(tmp);
  }
}

function removeDirQuiet(dirPath: string | null | undefined): void {
  if (!dirPath) return;
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Pure Node.js streaming extractor for `paperforge-skills-<tag>.tar.gz`.
 * Validates every entry against path traversal, skips symlinks and Python
 * bytecode caches, enforces strict byte limits, and verifies `SKILL.md` exists.
 */
async function extractSkillsBundleTarGz(
  archivePath: string,
  stageDir: string,
  plat: NodeJS.Platform
): Promise<number> {
  fs.mkdirSync(stageDir, { recursive: true });
  let totalExtracted = 0;
  let fileCount = 0;

  await new Promise<void>((resolve, reject) => {
    const rs = fs.createReadStream(archivePath);
    const gunzip = zlib.createGunzip();
    let buf: Buffer = Buffer.alloc(0);
    let state: "header" | "body" | "skip" | "done" = "header";
    let entryRemaining = 0;
    let entryPad = 0;
    let activeType: "file" | "longname" | null = null;
    let activeChunks: Buffer[] = [];
    let activeTargetPath = "";
    let activeExec = false;
    let pendingLongName: string | null = null;
    let failed = false;

    const fail = (err: unknown) => {
      if (failed) return;
      failed = true;
      rs.destroy();
      gunzip.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const finishEntry = () => {
      if (activeType === "longname") {
        pendingLongName = Buffer.concat(activeChunks)
          .toString("utf-8")
          .replace(/\0+$/, "");
      } else if (activeType === "file" && activeTargetPath) {
        fs.mkdirSync(path.dirname(activeTargetPath), { recursive: true });
        fs.writeFileSync(
          activeTargetPath,
          Buffer.concat(activeChunks),
          activeExec ? { mode: 0o755 } : undefined
        );
        if (activeExec) applyExecutablePerms(activeTargetPath, plat);
        fileCount += 1;
      }
      activeType = null;
      activeChunks = [];
      activeTargetPath = "";
      activeExec = false;
    };

    const processBuffer = () => {
      while (!failed && state !== "done") {
        if (state === "header") {
          if (buf.length < 512) return;
          const hdr = buf.subarray(0, 512);
          buf = buf.subarray(512);
          if (hdr.every((b) => b === 0)) {
            state = "done";
            return;
          }
          const namePart = readTarString(hdr, 0, 100);
          const prefix = readTarString(hdr, 345, 155);
          const mode = readTarOctal(hdr, 100, 8);
          const size = readTarOctal(hdr, 124, 12);
          const typeFlag = String.fromCharCode(hdr[156] || 48);
          const fullRaw =
            pendingLongName ?? (prefix ? `${prefix}/${namePart}` : namePart);
          pendingLongName = null;
          entryRemaining = size;
          entryPad = (512 - (size % 512)) % 512;

          if (typeFlag === "L") {
            activeType = "longname";
            activeChunks = [];
            state = size > 0 ? "body" : "skip";
          } else if (typeFlag === "0" || typeFlag === "\0") {
            const clean = sanitizeArchiveEntryPath(fullRaw);
            const parts = clean ? clean.split("/") : [];
            const relParts =
              parts.length > 1 && parts[0].toLowerCase() === "paperforge"
                ? parts.slice(1)
                : parts;
            const skip =
              relParts.length === 0 ||
              relParts.some((p) => p === "__pycache__" || p === "..") ||
              relParts[relParts.length - 1].endsWith(".pyc") ||
              relParts[relParts.length - 1].endsWith(".pyo");
            if (skip) {
              activeType = null;
              state = size > 0 ? "skip" : "header";
            } else {
              if (size > MAX_SKILLS_ENTRY_BYTES) {
                fail(new Error(`Skill entry ${clean} exceeds size cap`));
                return;
              }
              if (totalExtracted + size > MAX_SKILLS_EXTRACTED_TOTAL_BYTES) {
                fail(new Error("Skills bundle extraction exceeds size cap"));
                return;
              }
              const dest = path.join(stageDir, ...relParts);
              const resolvedStage = path.resolve(stageDir);
              const resolvedDest = path.resolve(dest);
              if (!resolvedDest.startsWith(resolvedStage + path.sep)) {
                fail(new Error(`Blocked path traversal entry: ${clean}`));
                return;
              }
              totalExtracted += size;
              activeType = "file";
              activeTargetPath = dest;
              activeChunks = [];
              activeExec = plat !== "win32" && (mode & 0o111) !== 0;
              state = size > 0 ? "body" : "skip";
              if (size === 0) finishEntry();
            }
          } else {
            activeType = null;
            state = size > 0 ? "skip" : "header";
          }
        } else if (state === "body") {
          if (buf.length === 0) return;
          const take = Math.min(buf.length, entryRemaining);
          activeChunks.push(Buffer.from(buf.subarray(0, take)));
          buf = buf.subarray(take);
          entryRemaining -= take;
          if (entryRemaining === 0) {
            finishEntry();
            entryRemaining = entryPad;
            entryPad = 0;
            state = entryRemaining > 0 ? "skip" : "header";
          }
        } else if (state === "skip") {
          if (entryRemaining === 0) {
            state = "header";
            continue;
          }
          if (buf.length === 0) return;
          const take = Math.min(buf.length, entryRemaining + entryPad);
          buf = buf.subarray(take);
          if (take <= entryRemaining) {
            entryRemaining -= take;
          } else {
            entryPad -= take - entryRemaining;
            entryRemaining = 0;
          }
          if (entryRemaining === 0 && entryPad === 0) {
            state = "header";
          }
        }
      }
    };

    rs.on("error", fail);
    gunzip.on("error", fail);
    gunzip.on("data", (chunk: Buffer) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      try {
        processBuffer();
      } catch (err) {
        fail(err);
      }
    });
    gunzip.on("end", () => {
      if (!failed) resolve();
    });
    rs.pipe(gunzip);
  });

  if (fileCount === 0 || !fs.existsSync(path.join(stageDir, "SKILL.md"))) {
    throw new Error("Skills bundle archive missing paperforge/SKILL.md");
  }
  return fileCount;
}

/**
 * Download, SHA-256 verify (PF-SEC-001: official `github.com` checksums only),
 * and atomically extract `paperforge-skills-<tag>.tar.gz` into
 * `<daemon_dir>/skills/paperforge` so `paperforge-daemon`'s `skill sync-hub`
 * works on Zero-Python machines without a repo checkout.
 * Never throws.
 */
export async function ensureSkillsBundleDownloaded(
  version: string,
  opts: EnsureSkillsBundleOptions = {}
): Promise<EnsureSkillsBundleResult> {
  const log = opts.logger ?? defaultLogger;
  const plat = opts.platform ?? process.platform;
  const home = opts.home;
  const tag = normalizeSkillsTag(version);
  if (!tag) {
    return {
      ok: false,
      dir: null,
      downloaded: false,
      tag: "",
      errorCode: "INVALID_VERSION",
      error: "Missing release version tag for skills bundle download",
    };
  }

  const targetDir = skillsBundleDir(home, plat);
  const metaFile = skillsBundleMetaFile(home, plat);
  const skillsParent = path.dirname(targetDir);
  const skillMdPath = path.join(targetDir, "SKILL.md");
  const meta = readSkillsBundleMeta(home, plat);

  if (!opts.force && fs.existsSync(skillMdPath) && meta && meta.tag === tag) {
    return {
      ok: true,
      dir: targetDir,
      downloaded: false,
      tag,
      fileCount: meta.fileCount,
    };
  }

  if (process.env.PAPERFORGE_DISABLE_COMPANION_DOWNLOAD === "1") {
    return fs.existsSync(skillMdPath)
      ? { ok: true, dir: targetDir, downloaded: false, tag }
      : {
          ok: false,
          dir: null,
          downloaded: false,
          tag,
          errorCode: "SKILL_BUNDLE_NOT_DOWNLOADED",
          error: "Skills bundle download disabled and bundle is missing",
        };
  }

  const assetName = `paperforge-skills-${tag}.tar.gz`;
  const baseRelease = `https://github.com/${PAPERFORGE_GITHUB_REPO}/releases/download/${tag}`;
  const cnMirrors = [
    `https://ghfast.top/${baseRelease}`,
    `https://gh-proxy.com/${baseRelease}`,
  ];
  const bases = preferCnGithubMirrors()
    ? [...cnMirrors, baseRelease]
    : [baseRelease, ...cnMirrors];
  const httpEnv = envWithProxyOverride(process.env, opts.proxyUrl);

  const checksumFetcher =
    opts.fetchChecksumBuffer ??
    opts.fetchBuffer ??
    ((u: string) => httpsGetBuffer(u, 5, 10000, MAX_CHECKSUMS_BYTES, httpEnv));

  let expectedSha: string | null = null;
  let lastError = `Failed to fetch ${assetName}`;
  try {
    const checksumBuf = await checksumFetcher(`${baseRelease}/checksums.txt`);
    expectedSha = parseChecksumForAsset(
      checksumBuf.toString("utf-8"),
      assetName
    );
    if (!expectedSha) {
      lastError = `${assetName} missing from ${tag} checksums.txt`;
      log("warn", `companion-bins: ${lastError}`);
      return {
        ok: false,
        dir: null,
        downloaded: false,
        tag,
        errorCode: "CHECKSUM_FAILED",
        error: lastError,
      };
    }
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
    log(
      "warn",
      `companion-bins: skills checksum fetch failed for ${tag}: ${lastError}`
    );
    return {
      ok: false,
      dir: null,
      downloaded: false,
      tag,
      errorCode: "SKILL_BUNDLE_NOT_DOWNLOADED",
      error: lastError,
    };
  }

  for (const base of bases) {
    let tmpArchive: string | null = null;
    let stageDir: string | null = null;
    let backupDir: string | null = null;
    try {
      fs.mkdirSync(skillsParent, { recursive: true });
      const url = `${base}/${assetName}`;
      tmpArchive = path.join(
        skillsParent,
        `.paperforge-skills-${process.pid}-${Date.now()}.tar.gz.tmp`
      );
      let actualSha: string;
      if (opts.downloadToFile) {
        actualSha = (
          await opts.downloadToFile(url, tmpArchive, MAX_SKILLS_ARCHIVE_BYTES)
        ).toLowerCase();
      } else if (opts.fetchBuffer) {
        const buf = await opts.fetchBuffer(url);
        if (buf.length === 0) {
          lastError = `Empty skills archive from ${base}`;
          continue;
        }
        if (buf.length > MAX_SKILLS_ARCHIVE_BYTES) {
          throw new Error(
            `Skills archive size ${buf.length} exceeds cap ${MAX_SKILLS_ARCHIVE_BYTES}`
          );
        }
        actualSha = crypto
          .createHash("sha256")
          .update(buf)
          .digest("hex")
          .toLowerCase();
        if (actualSha !== expectedSha) {
          lastError = `SHA-256 mismatch for ${assetName} from ${base} (expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)})`;
          log("warn", `companion-bins: ${lastError}`);
          continue;
        }
        fs.writeFileSync(tmpArchive, buf, { mode: 0o600 });
      } else {
        actualSha = await httpsDownloadToFile(
          url,
          tmpArchive,
          MAX_SKILLS_ARCHIVE_BYTES,
          5,
          60_000,
          httpEnv
        );
      }

      if (actualSha !== expectedSha) {
        lastError = `SHA-256 mismatch for ${assetName} from ${base} (expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)})`;
        log("warn", `companion-bins: ${lastError}`);
        continue;
      }

      stageDir = path.join(
        skillsParent,
        `.paperforge-stage-${process.pid}-${Date.now()}`
      );
      const fileCount = await extractSkillsBundleTarGz(
        tmpArchive,
        stageDir,
        plat
      );
      unlinkQuiet(tmpArchive);
      tmpArchive = null;

      if (fs.existsSync(targetDir)) {
        backupDir = path.join(
          skillsParent,
          `.paperforge-old-${process.pid}-${Date.now()}`
        );
        fs.renameSync(targetDir, backupDir);
      }
      try {
        fs.renameSync(stageDir, targetDir);
        stageDir = null;
      } catch (swapErr) {
        if (
          backupDir &&
          fs.existsSync(backupDir) &&
          !fs.existsSync(targetDir)
        ) {
          try {
            fs.renameSync(backupDir, targetDir);
          } catch {
            // Preserve backupDir if rollback fails
          }
        }
        throw swapErr;
      }
      removeDirQuiet(backupDir);
      backupDir = null;

      try {
        writeSkillsMetaAtomic(metaFile, {
          tag,
          sha256: actualSha,
          extractedDir: targetDir,
          fileCount,
          checkedAt: Date.now(),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log("warn", `companion-bins: failed to write skills meta: ${msg}`);
      }

      return {
        ok: true,
        dir: targetDir,
        downloaded: true,
        tag,
        fileCount,
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      log(
        "warn",
        `companion-bins: skills bundle failed from ${base}: ${lastError}`
      );
    } finally {
      unlinkQuiet(tmpArchive);
      removeDirQuiet(stageDir);
    }
  }

  return {
    ok: false,
    dir: fs.existsSync(skillMdPath) ? targetDir : null,
    downloaded: false,
    tag,
    errorCode: /checksum|sha-256/i.test(lastError)
      ? "CHECKSUM_FAILED"
      : /extract|missing paperforge\/SKILL\.md|traversal|size cap/i.test(
            lastError
          )
        ? "EXTRACT_FAILED"
        : "SKILL_BUNDLE_NOT_DOWNLOADED",
    error: lastError,
  };
}
