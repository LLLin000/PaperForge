/**
 * Companion Rust binary manager (`paperforge-embed`, `paperforge-ocr-rs`).
 *
 * Pure host-filesystem & HTTPS module (zero `child_process` imports).
 * Installs verified sibling binaries directly alongside `paperforge-daemon`
 * in `~/.paperforge/bin/` so `paperforge-daemon`'s sibling discovery finds
 * them automatically without any PATH mutation or user configuration.
 *
 * Security invariants (reused from `native-daemon.ts`):
 * - PF-SEC-001: `checksums.txt` is fetched ONLY from official `github.com`,
 *   failing closed if unreachable or if the target asset is missing.
 * - Binary downloads verify SHA-256 against `checksums.txt` BEFORE staging.
 * - Writes use temp-file + atomic `renameSync` (never truncating an existing
 *   live binary on mismatch or network failure) and `chmod 0o755` on Unix.
 * - Non-blocking best-effort: never throws to callers or crashes startup.
 */

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import {
  MAX_CHECKSUMS_BYTES,
  ensureExecutableMode,
  httpsGetBuffer,
  isValidSha256Hex,
  managedNativeDaemonPath,
  nativeDaemonTargetTriple,
  parseChecksumForAsset,
  preferCnGithubMirrors,
  sha256FileAsync,
  unlinkQuiet,
} from "./native-daemon";

export type CompanionBinaryName = "paperforge-embed" | "paperforge-ocr-rs";

export interface CompanionBinarySpec {
  readonly name: CompanionBinaryName;
  readonly repo: string;
  readonly defaultTag: string;
  readonly assetPrefix: string;
  readonly stableFilenameBase: string;
  readonly metaFilename: string;
  readonly maxBinaryBytes: number;
  readonly envOverride: string;
  /** Linux C library suffix for release asset triples (defaults to `"musl"`). */
  readonly linuxLibc?: "musl" | "gnu";
}

export const MAX_COMPANION_BINARY_BYTES = 64 * 1024 * 1024;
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
    defaultTag: "v0.2.1",
    assetPrefix: "paperforge-ocr-rs",
    stableFilenameBase: "paperforge-ocr-rs",
    metaFilename: ".ocr-rs-meta.json",
    maxBinaryBytes: MAX_COMPANION_BINARY_BYTES,
    envOverride: "PAPERFORGE_OCR_BIN",
    linuxLibc: "gnu",
  },
};

export const COMPANION_BINARY_NAMES: readonly CompanionBinaryName[] = [
  "paperforge-embed",
  "paperforge-ocr-rs",
];

export interface CompanionBinaryMeta {
  tag: string;
  sha256: string;
  binaryPath: string;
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

export function companionBinDir(
  home?: string,
  platform: NodeJS.Platform = process.platform
): string {
  return path.dirname(managedNativeDaemonPath(home, platform));
}

export function companionBinaryAssetName(
  name: CompanionBinaryName,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string | null {
  const spec = COMPANION_BINARY_SPECS[name];
  if (!spec) return null;
  const triple = nativeDaemonTargetTriple(platform, arch);
  if (!triple) return null;
  const resolvedTriple =
    platform === "linux" && spec.linuxLibc === "gnu"
      ? triple.replace(/-musl$/, "-gnu")
      : triple;
  const ext = platform === "win32" ? ".exe" : "";
  return `${spec.assetPrefix}-${resolvedTriple}${ext}`;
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
  fetchBuffer?: (url: string) => Promise<Buffer>;
  logger?: CompanionLogger;
}

/**
 * Ensure a pinned companion Rust binary is installed in `~/.paperforge/bin/`
 * right next to `paperforge-daemon`, verified via SHA-256 against the official
 * `github.com` release `checksums.txt`, and swapped atomically.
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

  if (process.env.PAPERFORGE_DISABLE_COMPANION_DOWNLOAD === "1") {
    return locateCompanionBinary(name, {
      home: opts.home,
      platform: opts.platform,
    });
  }

  const plat = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const home = opts.home;
  const destPath = managedCompanionBinaryPath(name, home, plat);
  const binDir = path.dirname(destPath);
  const metaFile = companionBinaryMetaFile(name, home, plat);
  const wantTag = normalizeCompanionTag(opts.tag ?? spec.defaultTag);
  const assetName = companionBinaryAssetName(name, plat, arch);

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

  // Zero-network fast path when tag + SHA-256 match and remote check TTL is fresh.
  if (
    !opts.forceCheck &&
    (!opts.fetchBuffer || opts.useRemoteTtl === true) &&
    existingPath &&
    !existingCorrupted &&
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
    log(
      "warn",
      `companion-bins: unsupported target (${plat}/${arch}) for ${name}`
    );
    return existingCorrupted ? null : existingPath;
  }

  const checksumFetcher =
    opts.fetchBuffer ??
    ((u: string) => httpsGetBuffer(u, 5, 10000, MAX_CHECKSUMS_BYTES));
  const binaryFetcher =
    opts.fetchBuffer ??
    ((u: string) => httpsGetBuffer(u, 5, 30000, spec.maxBinaryBytes));

  const baseRelease = `https://github.com/${spec.repo}/releases/download/${wantTag}`;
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
      log(
        "warn",
        `companion-bins: ${assetName} missing from ${spec.repo} ${wantTag} checksums.txt`
      );
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log(
      "warn",
      `companion-bins: checksum fetch failed for ${name} (${wantTag}): ${msg}`
    );
    expectedSha = null;
  }

  if (!expectedSha) {
    return existingCorrupted ? null : existingPath;
  }

  // Content-addressed short-circuit: skip binary download when live bytes match
  // the official published SHA-256 and recorded tag.
  if (
    existingPath &&
    installedSha &&
    installedSha === expectedSha &&
    meta?.tag === wantTag
  ) {
    try {
      writeMetaAtomic(metaFile, {
        tag: wantTag,
        sha256: installedSha,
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
      const binBuf = await binaryFetcher(`${base}/${assetName}`);
      if (binBuf.length === 0) {
        log("warn", `companion-bins: empty payload for ${name} from ${base}`);
        continue;
      }
      const actualSha = crypto
        .createHash("sha256")
        .update(binBuf)
        .digest("hex")
        .toLowerCase();
      if (actualSha !== expectedSha) {
        log(
          "warn",
          `companion-bins: SHA-256 mismatch for ${name} from ${base} (expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)})`
        );
        continue;
      }

      fs.mkdirSync(binDir, { recursive: true });
      tmpPath = `${destPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, binBuf, { mode: 0o755 });
      ensureExecutableMode(tmpPath, plat);
      fs.renameSync(tmpPath, destPath);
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

      return destPath;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(
        "warn",
        `companion-bins: download failed for ${name} from ${base}: ${msg}`
      );
    } finally {
      unlinkQuiet(tmpPath);
    }
  }

  return existingCorrupted ? null : existingPath;
}

export interface EnsureAllCompanionBinariesOptions extends Omit<
  EnsureCompanionBinaryOptions,
  "tag"
> {
  tags?: Partial<Record<CompanionBinaryName, string>>;
}

/**
 * Best-effort download/verification of all pinned companion Rust binaries
 * (`paperforge-embed` and `paperforge-ocr-rs`). One failing binary never
 * blocks or rejects the other. Never throws.
 */
export async function ensureAllCompanionBinaries(
  opts: EnsureAllCompanionBinariesOptions = {}
): Promise<Record<CompanionBinaryName, string | null>> {
  const { tags, ...rest } = opts;
  const results: Record<CompanionBinaryName, string | null> = {
    "paperforge-embed": null,
    "paperforge-ocr-rs": null,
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
