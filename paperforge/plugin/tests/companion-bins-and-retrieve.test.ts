import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as zlib from "zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PaperForgeClient } from "../src/client/paperforge-client";
import type { Transport } from "../src/client/transport";
import { managedNativeDaemonPath } from "../src/services/native-daemon";
import {
  COMPANION_BINARY_SPECS,
  MAX_COMPANION_ARCHIVE_BYTES,
  companionBinDir,
  companionBinaryAssetName,
  companionBinaryMetaFile,
  diagnoseCompanionBinaryTarget,
  ensureAllCompanionBinaries,
  ensureCompanionBinary,
  ensureCompanionBinaryById,
  ensureCompanionBinaryDetailed,
  getLastCompanionBinaryError,
  locateCompanionBinary,
  managedCompanionBinaryPath,
  readCompanionBinaryMeta,
} from "../src/services/companion-bins";
import {
  PaperForgeFloatingOrb,
  classifyFetchOutcome,
  isFetchSuccessStatus,
  parseFetchInputEntries,
} from "../src/views/floating-orb";
import {
  renderV21FetchTab,
  type V21SettingsHost,
} from "../src/settings-v21-layout";

function buildTestZip(
  entries: Array<{
    name: string;
    data: Buffer;
    compress?: boolean;
    unixMode?: number;
  }>
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf-8");
    const method = entry.compress ? 8 : 0;
    const compData = entry.compress
      ? zlib.deflateRawSync(entry.data)
      : entry.data;
    const lh = Buffer.alloc(30 + nameBuf.length);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(compData.length, 18);
    lh.writeUInt32LE(entry.data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(lh, 30);
    localParts.push(lh, compData);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4); // version made by Unix (3)
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(compData.length, 20);
    cd.writeUInt32LE(entry.data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    if (entry.unixMode !== undefined) {
      cd.writeUInt32LE((entry.unixMode << 16) >>> 0, 38);
    }
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    cdParts.push(cd);

    offset += lh.length + compData.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function buildTestTarGz(
  entries: Array<{ name: string; data: Buffer }>
): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const hdr = Buffer.alloc(512);
    hdr.write(entry.name, 0, Math.min(100, entry.name.length), "utf-8");
    hdr.write("0000755\0", 100, 8, "ascii");
    hdr.write(
      entry.data.length.toString(8).padStart(11, "0") + "\0",
      124,
      12,
      "ascii"
    );
    hdr.write("0", 156, 1, "ascii");
    hdr.write("ustar\0", 257, 6, "ascii");
    blocks.push(hdr);
    if (entry.data.length > 0) {
      blocks.push(entry.data);
      const pad = (512 - (entry.data.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad));
    }
  }
  blocks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(blocks));
}

function sha256Hex(buf: Buffer | string): string {
  return crypto.createHash("sha256").update(buf).digest("hex").toLowerCase();
}

function makeTempHome(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pf-companion-${label}-`));
}

function makeTransport(overrides: Partial<Transport> = {}): Transport {
  return {
    execute: vi.fn(async () => JSON.stringify({ ok: true, data: {} })),
    stream: vi.fn(() => {
      throw new Error("stream not expected");
    }),
    ...overrides,
  };
}

describe("companion-bins asset naming & install paths", () => {
  const cases: Array<{
    platform: NodeJS.Platform;
    arch: string;
    embedTriple: string;
    ocrTriple: string;
    ext: string;
  }> = [
    {
      platform: "win32",
      arch: "x64",
      embedTriple: "x86_64-pc-windows-msvc",
      ocrTriple: "x86_64-pc-windows-msvc",
      ext: ".exe",
    },
    {
      platform: "win32",
      arch: "arm64",
      embedTriple: "aarch64-pc-windows-msvc",
      ocrTriple: "aarch64-pc-windows-msvc",
      ext: ".exe",
    },
    {
      platform: "darwin",
      arch: "arm64",
      embedTriple: "aarch64-apple-darwin",
      ocrTriple: "aarch64-apple-darwin",
      ext: "",
    },
    {
      platform: "darwin",
      arch: "x64",
      embedTriple: "x86_64-apple-darwin",
      ocrTriple: "x86_64-apple-darwin",
      ext: "",
    },
    {
      platform: "linux",
      arch: "x64",
      embedTriple: "x86_64-unknown-linux-musl",
      ocrTriple: "x86_64-unknown-linux-gnu",
      ext: "",
    },
    {
      platform: "linux",
      arch: "arm64",
      embedTriple: "aarch64-unknown-linux-musl",
      ocrTriple: "aarch64-unknown-linux-gnu",
      ext: "",
    },
  ];

  it("maps win32/darwin/linux x64/arm64 to matching asset triples (-musl for embed, -gnu for ocr-rs on Linux)", () => {
    for (const c of cases) {
      expect(
        companionBinaryAssetName("paperforge-embed", c.platform, c.arch)
      ).toBe(`paperforge-embed-${c.embedTriple}${c.ext}`);
      expect(
        companionBinaryAssetName("paperforge-ocr-rs", c.platform, c.arch)
      ).toBe(`paperforge-ocr-rs-${c.ocrTriple}${c.ext}`);
    }
    expect(
      companionBinaryAssetName("paperforge-embed", "freebsd", "x64")
    ).toBeNull();
    expect(
      companionBinaryAssetName("paperforge-ocr-rs", "linux", "ia32")
    ).toBeNull();
  });

  it("pins exact repos, tags, archive specs, and sibling install dir matching paperforge-daemon", () => {
    expect(COMPANION_BINARY_SPECS["paperforge-embed"]).toMatchObject({
      repo: "LLLin000/PaperForge-embed",
      defaultTag: "v0.2.0",
      assetPrefix: "paperforge-embed",
      stableFilenameBase: "paperforge-embed",
      linuxLibc: "musl",
    });
    expect(COMPANION_BINARY_SPECS["paperforge-ocr-rs"]).toMatchObject({
      repo: "LLLin000/PaperForge-ocr",
      defaultTag: "v0.2.2",
      assetPrefix: "paperforge-ocr-rs",
      stableFilenameBase: "paperforge-ocr-rs",
      linuxLibc: "gnu",
    });
    expect(COMPANION_BINARY_SPECS["paperforge-fetch"]).toMatchObject({
      repo: "LLLin000/paperforge-fetch",
      defaultTag: "v0.1.7",
      checksumFilename: "checksums.txt",
      stableFilenameBase: "paperforge-fetch",
    });
    expect(COMPANION_BINARY_SPECS["paperforge-trans"]).toMatchObject({
      repo: "LLLin000/PaperForge-trans",
      defaultTag: "v0.4.4",
      checksumFilename: "SHA256SUMS.txt",
      maxBinaryBytes: MAX_COMPANION_ARCHIVE_BYTES,
      bundleSubdirs: ["fonts"],
      bundleRootFiles: ["libpdfium.so", "libpdfium.dylib", "pdfium.dll"],
      stableFilenameBase: "paperforge-trans",
    });

    expect(companionBinaryAssetName("paperforge-fetch", "win32", "x64")).toBe(
      "paperforge-fetch-windows-x64.zip"
    );
    expect(
      companionBinaryAssetName("paperforge-fetch", "darwin", "arm64")
    ).toBe("paperforge-fetch-macos-arm64.tar.gz");
    expect(companionBinaryAssetName("paperforge-fetch", "darwin", "x64")).toBe(
      "paperforge-fetch-macos-x64.tar.gz"
    );
    expect(companionBinaryAssetName("paperforge-fetch", "linux", "x64")).toBe(
      "paperforge-fetch-linux-x64.tar.gz"
    );
    expect(
      companionBinaryAssetName("paperforge-fetch", "win32", "arm64")
    ).toBeNull();

    expect(companionBinaryAssetName("paperforge-trans", "win32", "x64")).toBe(
      "PaperForge-trans-v0.4.4-windows-x86_64.zip"
    );
    expect(
      companionBinaryAssetName("paperforge-trans", "darwin", "arm64")
    ).toBe("PaperForge-trans-v0.4.4-macos-aarch64.zip");
    expect(companionBinaryAssetName("paperforge-trans", "darwin", "x64")).toBe(
      "PaperForge-trans-v0.4.4-macos-x86_64.zip"
    );
    expect(companionBinaryAssetName("paperforge-trans", "linux", "x64")).toBe(
      "PaperForge-trans-v0.4.4-linux-x86_64.zip"
    );

    const home = "/tmp/fake-home";
    for (const platform of ["win32", "darwin", "linux"] as NodeJS.Platform[]) {
      const daemonDir = path.dirname(managedNativeDaemonPath(home, platform));
      expect(companionBinDir(home, platform)).toBe(daemonDir);
      const ext = platform === "win32" ? ".exe" : "";
      expect(
        managedCompanionBinaryPath("paperforge-embed", home, platform)
      ).toBe(path.join(daemonDir, `paperforge-embed${ext}`));
      expect(
        managedCompanionBinaryPath("paperforge-ocr-rs", home, platform)
      ).toBe(path.join(daemonDir, `paperforge-ocr-rs${ext}`));
      expect(
        managedCompanionBinaryPath("paperforge-fetch", home, platform)
      ).toBe(path.join(daemonDir, `paperforge-fetch${ext}`));
      expect(
        managedCompanionBinaryPath("paperforge-trans", home, platform)
      ).toBe(path.join(daemonDir, `paperforge-trans${ext}`));
    }
  });
});

describe("companion-bins locate & download lifecycle", () => {
  let tmpHome: string;
  const origDisable = process.env.PAPERFORGE_DISABLE_COMPANION_DOWNLOAD;

  beforeEach(() => {
    tmpHome = makeTempHome("lifecycle");
    delete process.env.PAPERFORGE_DISABLE_COMPANION_DOWNLOAD;
  });

  afterEach(() => {
    if (origDisable === undefined) {
      delete process.env.PAPERFORGE_DISABLE_COMPANION_DOWNLOAD;
    } else {
      process.env.PAPERFORGE_DISABLE_COMPANION_DOWNLOAD = origDisable;
    }
    try {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  });

  it("locateCompanionBinary honors explicit path, env override, and managed sibling path", () => {
    const plat: NodeJS.Platform = "linux";
    const explicit = path.join(tmpHome, "custom-embed");
    const envBin = path.join(tmpHome, "env-embed");
    const managed = managedCompanionBinaryPath(
      "paperforge-embed",
      tmpHome,
      plat
    );
    fs.mkdirSync(path.dirname(managed), { recursive: true });
    fs.writeFileSync(managed, Buffer.from("managed-bin"));
    expect(
      locateCompanionBinary("paperforge-embed", {
        home: tmpHome,
        platform: plat,
      })
    ).toBe(managed);

    // Empty file is ignored
    fs.writeFileSync(managed, Buffer.alloc(0));
    expect(
      locateCompanionBinary("paperforge-embed", {
        home: tmpHome,
        platform: plat,
      })
    ).toBeNull();

    // Env override beats managed path
    fs.writeFileSync(managed, Buffer.from("managed-bin"));
    fs.writeFileSync(envBin, Buffer.from("env-bin"));
    expect(
      locateCompanionBinary("paperforge-embed", {
        home: tmpHome,
        platform: plat,
        env: { PAPERFORGE_EMBED_BIN: envBin },
      })
    ).toBe(envBin);

    // Explicit path beats env override
    fs.writeFileSync(explicit, Buffer.from("explicit-bin"));
    expect(
      locateCompanionBinary("paperforge-embed", {
        home: tmpHome,
        platform: plat,
        explicitPath: explicit,
        env: { PAPERFORGE_EMBED_BIN: envBin },
      })
    ).toBe(explicit);
  });

  it("downloads, verifies SHA-256 from official github.com, installs atomically, and short-circuits when up to date", async () => {
    const plat: NodeJS.Platform = "linux";
    const arch = "x64";
    const assetName = companionBinaryAssetName("paperforge-embed", plat, arch)!;
    const payload = Buffer.from("#!/bin/sh\necho paperforge-embed 0.2.0\n");
    const sha = sha256Hex(payload);
    const checksumsText = `${sha}  ${assetName}\n`;
    const checksumUrl =
      "https://github.com/LLLin000/PaperForge-embed/releases/download/v0.2.0/checksums.txt";
    const fetchedUrls: string[] = [];

    const fetchBuffer = vi.fn(async (url: string) => {
      fetchedUrls.push(url);
      if (url === checksumUrl) return Buffer.from(checksumsText, "utf-8");
      if (url.endsWith(`/${assetName}`)) return payload;
      throw new Error(`Unexpected URL: ${url}`);
    });

    const installed = await ensureCompanionBinary("paperforge-embed", {
      home: tmpHome,
      platform: plat,
      arch,
      fetchBuffer,
    });
    const expectedDest = managedCompanionBinaryPath(
      "paperforge-embed",
      tmpHome,
      plat
    );
    expect(installed).toBe(expectedDest);
    expect(fs.readFileSync(expectedDest)).toEqual(payload);
    expect(fetchedUrls[0]).toBe(checksumUrl);
    expect(fetchedUrls.some((u) => u.endsWith(`/${assetName}`))).toBe(true);

    const meta = readCompanionBinaryMeta("paperforge-embed", tmpHome, plat);
    expect(meta).toMatchObject({
      tag: "v0.2.0",
      sha256: sha,
      binaryPath: expectedDest,
    });
    expect(
      fs.existsSync(companionBinaryMetaFile("paperforge-embed", tmpHome, plat))
    ).toBe(true);

    // No stray .tmp files left behind
    const binEntries = fs.readdirSync(companionBinDir(tmpHome, plat));
    expect(binEntries.some((f) => f.endsWith(".tmp"))).toBe(false);

    // Up-to-date short-circuit WITH useRemoteTtl: zero network calls!
    fetchedUrls.length = 0;
    const cached = await ensureCompanionBinary("paperforge-embed", {
      home: tmpHome,
      platform: plat,
      arch,
      useRemoteTtl: true,
      fetchBuffer,
    });
    expect(cached).toBe(expectedDest);
    expect(fetchedUrls).toHaveLength(0);

    // Up-to-date short-circuit WITHOUT useRemoteTtl: verifies checksums.txt only, skips binary download!
    fetchedUrls.length = 0;
    const verified = await ensureCompanionBinary("paperforge-embed", {
      home: tmpHome,
      platform: plat,
      arch,
      fetchBuffer,
    });
    expect(verified).toBe(expectedDest);
    expect(fetchedUrls).toEqual([checksumUrl]);
  });

  it("fails closed on SHA-256 mismatch and leaves existing valid binary intact", async () => {
    const plat: NodeJS.Platform = "win32";
    const arch = "x64";
    const assetName = companionBinaryAssetName(
      "paperforge-ocr-rs",
      plat,
      arch
    )!;
    const goodBytes = Buffer.from("good-binary-bytes");
    const badBytes = Buffer.from("tampered-binary-bytes");
    const logs: string[] = [];

    // 1. Fresh install with mismatched SHA-256 writes nothing to disk
    const res1 = await ensureCompanionBinary("paperforge-ocr-rs", {
      home: tmpHome,
      platform: plat,
      arch,
      fetchBuffer: vi.fn(async (url: string) => {
        if (url.endsWith("/checksums.txt")) {
          return Buffer.from(`${sha256Hex(goodBytes)}  ${assetName}\n`);
        }
        return badBytes;
      }),
      logger: (_lvl, msg) => logs.push(msg),
    });
    expect(res1).toBeNull();
    const dest = managedCompanionBinaryPath("paperforge-ocr-rs", tmpHome, plat);
    expect(fs.existsSync(dest)).toBe(false);
    expect(logs.some((m) => m.includes("SHA-256 mismatch"))).toBe(true);

    // 2. Existing valid binary is preserved when remote upgrade fails checksum
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, goodBytes);
    fs.writeFileSync(
      companionBinaryMetaFile("paperforge-ocr-rs", tmpHome, plat),
      JSON.stringify({
        tag: "v0.1.9",
        sha256: sha256Hex(goodBytes),
        binaryPath: dest,
        checkedAt: 0,
      })
    );
    const res2 = await ensureCompanionBinary("paperforge-ocr-rs", {
      home: tmpHome,
      platform: plat,
      arch,
      tag: "v0.2.0",
      fetchBuffer: vi.fn(async (url: string) => {
        if (url.endsWith("/checksums.txt")) {
          return Buffer.from(
            `${sha256Hex(Buffer.from("new-good"))}  ${assetName}\n`
          );
        }
        return badBytes;
      }),
      logger: () => {},
    });
    expect(res2).toBe(dest);
    expect(fs.readFileSync(dest)).toEqual(goodBytes);
  });

  it("fails closed when checksums.txt is unreachable or missing asset entry (never downloads binary)", async () => {
    const plat: NodeJS.Platform = "darwin";
    const arch = "arm64";
    const binarySpy = vi.fn(async () => Buffer.from("should-not-download"));
    const fetchBuffer = vi.fn(async (url: string) => {
      if (url.endsWith("/checksums.txt")) {
        throw new Error("network down");
      }
      return binarySpy();
    });
    const res = await ensureCompanionBinary("paperforge-embed", {
      home: tmpHome,
      platform: plat,
      arch,
      fetchBuffer,
      logger: () => {},
    });
    expect(res).toBeNull();
    expect(binarySpy).not.toHaveBeenCalled();

    const resMissing = await ensureCompanionBinary("paperforge-embed", {
      home: tmpHome,
      platform: plat,
      arch,
      fetchBuffer: vi.fn(async (url: string) => {
        if (url.endsWith("/checksums.txt")) {
          return Buffer.from(`${sha256Hex("x")}  other-asset\n`);
        }
        return binarySpy();
      }),
      logger: () => {},
    });
    expect(resMissing).toBeNull();
    expect(binarySpy).not.toHaveBeenCalled();
  });

  it("ensureAllCompanionBinaries isolates failures across all 4 companions", async () => {
    const plat: NodeJS.Platform = "linux";
    const arch = "x64";
    const embedAsset = companionBinaryAssetName(
      "paperforge-embed",
      plat,
      arch
    )!;
    const embedBytes = Buffer.from("valid-embed");
    const results = await ensureAllCompanionBinaries({
      home: tmpHome,
      platform: plat,
      arch,
      fetchBuffer: vi.fn(async (url: string) => {
        if (
          url.includes("PaperForge-ocr") ||
          url.includes("paperforge-fetch") ||
          url.includes("PaperForge-trans")
        ) {
          throw new Error("release unavailable");
        }
        if (url.endsWith("/checksums.txt")) {
          return Buffer.from(`${sha256Hex(embedBytes)}  ${embedAsset}\n`);
        }
        return embedBytes;
      }),
      logger: () => {},
    });

    expect(results["paperforge-embed"]).toBe(
      managedCompanionBinaryPath("paperforge-embed", tmpHome, plat)
    );
    expect(results["paperforge-ocr-rs"]).toBeNull();
    expect(results["paperforge-fetch"]).toBeNull();
    expect(results["paperforge-trans"]).toBeNull();
  });

  it("extracts paperforge-trans zip (exe + bundled fonts, blocks path traversal) via ensureCompanionBinaryById", async () => {
    const plat: NodeJS.Platform = "win32";
    const arch = "x64";
    const assetName = companionBinaryAssetName("paperforge-trans", plat, arch)!;
    const exeBytes = Buffer.from("fake-trans-pe-binary");
    const fontBytes = Buffer.from("fake-noto-serif-ttf");
    const zipBuf = buildTestZip([
      {
        name: "PaperForge-trans-v0.2.1-windows-x86_64/paperforge-trans.exe",
        data: exeBytes,
        compress: true,
      },
      {
        name: "PaperForge-trans-v0.2.1-windows-x86_64/fonts/NotoSerifSC.ttf",
        data: fontBytes,
        compress: true,
      },
      {
        name: "../../escaped.txt",
        data: Buffer.from("evil"),
        compress: false,
      },
    ]);
    const zipSha = sha256Hex(zipBuf);
    const installed = await ensureCompanionBinaryById("trans", {
      home: tmpHome,
      platform: plat,
      arch,
      fetchBuffer: vi.fn(async (url: string) => {
        if (url.endsWith("/SHA256SUMS.txt")) {
          return Buffer.from(`${zipSha}  ${assetName}\n`);
        }
        return zipBuf;
      }),
      logger: () => {},
    });
    const expectedDest = managedCompanionBinaryPath(
      "paperforge-trans",
      tmpHome,
      plat
    );
    expect(installed).toBe(expectedDest);
    expect(fs.readFileSync(expectedDest)).toEqual(exeBytes);
    expect(
      fs.readFileSync(
        path.join(companionBinDir(tmpHome, plat), "fonts", "NotoSerifSC.ttf")
      )
    ).toEqual(fontBytes);
    expect(fs.existsSync(path.join(tmpHome, "escaped.txt"))).toBe(false);
    expect(
      readCompanionBinaryMeta("paperforge-trans", tmpHome, plat)?.archiveSha256
    ).toBe(zipSha);
  });

  it("extracts paperforge-fetch tar.gz via ensureCompanionBinaryById with SHA-256 verification", async () => {
    const plat: NodeJS.Platform = "darwin";
    const arch = "arm64";
    const assetName = companionBinaryAssetName("paperforge-fetch", plat, arch)!;
    const exeBytes = Buffer.from("fake-fetch-macho-binary");
    const tgzBuf = buildTestTarGz([
      { name: "paperforge-fetch-macos-arm64/paperforge-fetch", data: exeBytes },
    ]);
    const tgzSha = sha256Hex(tgzBuf);
    const installed = await ensureCompanionBinaryById("fetch", {
      home: tmpHome,
      platform: plat,
      arch,
      fetchBuffer: vi.fn(async (url: string) => {
        if (url.endsWith("/checksums.txt")) {
          return Buffer.from(`${tgzSha}  ${assetName}\n`);
        }
        return tgzBuf;
      }),
      logger: () => {},
    });
    const expectedDest = managedCompanionBinaryPath(
      "paperforge-fetch",
      tmpHome,
      plat
    );
    expect(installed).toBe(expectedDest);
    expect(fs.readFileSync(expectedDest)).toEqual(exeBytes);
  });

  it("respects PAPERFORGE_DISABLE_COMPANION_DOWNLOAD=1", async () => {
    process.env.PAPERFORGE_DISABLE_COMPANION_DOWNLOAD = "1";
    const fetchBuffer = vi.fn(async () => {
      throw new Error("should not call fetchBuffer");
    });
    const res = await ensureCompanionBinary("paperforge-embed", {
      home: tmpHome,
      fetchBuffer,
    });
    expect(res).toBeNull();
    expect(fetchBuffer).not.toHaveBeenCalled();
  });

  it("extracts libpdfium.so atomically into binDir with 0o755 permissions while skipping legacy ocr/ directory", async () => {
    const plat: NodeJS.Platform = "linux";
    const arch = "x64";
    const assetName = companionBinaryAssetName("paperforge-trans", plat, arch)!;
    const exeBytes = Buffer.from("#!/bin/sh\necho paperforge-trans\n");
    const pdfiumBytes = Buffer.from("\x7fELFfake-libpdfium-so-bytes");
    const fontBytes = Buffer.from("fake-font-ttf");
    const helperScriptBytes = Buffer.from("#!/bin/sh\necho helper\n");
    const zipBuf = buildTestZip([
      {
        name: "PaperForge-trans-v0.4.3-linux-x86_64/paperforge-trans",
        data: exeBytes,
        compress: true,
        unixMode: 0o100755,
      },
      {
        name: "PaperForge-trans-v0.4.3-linux-x86_64/libpdfium.so",
        data: pdfiumBytes,
        compress: true,
        // Even if ZIP entry lacks Unix exec bit, .so MUST receive 0o755 on Linux
        unixMode: 0o100644,
      },
      {
        name: "PaperForge-trans-v0.4.3-linux-x86_64/fonts/NotoSerifSC.ttf",
        data: fontBytes,
        compress: true,
        unixMode: 0o100644,
      },
      {
        name: "PaperForge-trans-v0.4.3-linux-x86_64/fonts/run-helper.sh",
        data: helperScriptBytes,
        compress: false,
        unixMode: 0o100755,
      },
      {
        name: "PaperForge-trans-v0.4.3-linux-x86_64/ocr/paperforge-ocr",
        data: Buffer.from("legacy-200mb-pyinstaller-ocr"),
        compress: false,
        unixMode: 0o100755,
      },
      {
        name: "PaperForge-trans-v0.4.3-linux-x86_64/ocr/libpython3.11.so",
        data: Buffer.from("legacy-python-so"),
        compress: false,
        unixMode: 0o100755,
      },
    ]);
    const zipSha = sha256Hex(zipBuf);
    const installed = await ensureCompanionBinary("paperforge-trans", {
      home: tmpHome,
      platform: plat,
      arch,
      fetchBuffer: vi.fn(async (url: string) => {
        if (url.endsWith("/SHA256SUMS.txt")) {
          return Buffer.from(`${zipSha}  ${assetName}\n`);
        }
        return zipBuf;
      }),
      logger: () => {},
    });

    const binDir = companionBinDir(tmpHome, plat);
    const expectedExe = managedCompanionBinaryPath(
      "paperforge-trans",
      tmpHome,
      plat
    );
    const expectedPdfium = path.join(binDir, "libpdfium.so");
    const expectedFont = path.join(binDir, "fonts", "NotoSerifSC.ttf");
    const expectedHelper = path.join(binDir, "fonts", "run-helper.sh");

    expect(installed).toBe(expectedExe);
    expect(fs.readFileSync(expectedExe)).toEqual(exeBytes);
    expect(fs.existsSync(expectedPdfium)).toBe(true);
    expect(fs.readFileSync(expectedPdfium)).toEqual(pdfiumBytes);
    expect(fs.readFileSync(expectedFont)).toEqual(fontBytes);
    expect(fs.readFileSync(expectedHelper)).toEqual(helperScriptBytes);

    // Legacy ocr/ PyInstaller folder MUST NOT be extracted (reuses sibling paperforge-ocr-rs)
    expect(fs.existsSync(path.join(binDir, "ocr"))).toBe(false);
    expect(fs.existsSync(path.join(binDir, "libpython3.11.so"))).toBe(false);

    if (process.platform !== "win32") {
      expect(fs.statSync(expectedExe).mode & 0o777).toBe(0o755);
      expect(fs.statSync(expectedPdfium).mode & 0o777).toBe(0o755);
      expect(fs.statSync(expectedHelper).mode & 0o777).toBe(0o755);
    }
  });

  it("reports actionable unsupported-architecture diagnostics for win32-arm64 and linux-arm64 companions", async () => {
    expect(
      diagnoseCompanionBinaryTarget("paperforge-fetch", "win32", "arm64")
    ).toContain("Unsupported architecture (win32-arm64) for paperforge-fetch");
    expect(
      diagnoseCompanionBinaryTarget("paperforge-trans", "linux", "arm64")
    ).toContain("Unsupported architecture (linux-arm64) for paperforge-trans");
    expect(
      diagnoseCompanionBinaryTarget("paperforge-trans", "linux", "x64")
    ).toBeNull();

    const logs: string[] = [];
    const detailed = await ensureCompanionBinaryDetailed("paperforge-trans", {
      home: tmpHome,
      platform: "linux",
      arch: "arm64",
      logger: (_lvl, msg) => logs.push(msg),
    });
    expect(detailed.path).toBeNull();
    expect(detailed.error).toContain(
      "Unsupported architecture (linux-arm64) for paperforge-trans"
    );
    expect(getLastCompanionBinaryError("paperforge-trans")).toContain(
      "Unsupported architecture (linux-arm64) for paperforge-trans"
    );
    expect(
      logs.some((m) =>
        m.includes(
          "Unsupported architecture (linux-arm64) for paperforge-trans"
        )
      )
    ).toBe(true);
  });
});

describe("PaperForgeClient native.embed.* RPCs and retrieve() warm-bridge cutover", () => {
  it("parses nativeEmbedSearch, nativeEmbedIndex, and nativeEmbedRelations from daemon double envelope", async () => {
    const rpc = vi.fn(async (payload: Record<string, unknown>) => {
      switch (payload.op) {
        case "native.embed.search":
          return JSON.stringify({
            ok: true,
            command: "native.embed.search",
            data: {
              status: "succeeded",
              metrics: {
                duration_ms: 1,
                duration_us: 842,
                mode_requested: "hybrid",
                mode_effective: "hybrid",
              },
              data: {
                query: "auc sensitivity",
                mode: "hybrid",
                expanded_variants: ["auc sensitivity", "roc"],
                hits: [
                  {
                    doc_id: "DOC1",
                    unit_id: "U1",
                    kind: "body",
                    section_path: "Results > Validation",
                    page: 4,
                    block_id: "b12",
                    text: "External AUC was 0.91.",
                    score: 0.88,
                    rrf_score: 0.031,
                    bm25_score: 0.72,
                    vec_score: 0.81,
                    channels: ["bm25", "body_vec"],
                    query_intent: "metric",
                    metadata: { title: "Study One", year: 2025 },
                  },
                ],
              },
            },
          });
        case "native.embed.index":
          return JSON.stringify({
            ok: true,
            command: "native.embed.index",
            data: {
              status: "succeeded",
              metrics: { duration_ms: 12, duration_us: 12300 },
              data: {
                docs_total: 5,
                docs_updated: 1,
                units_input: 10,
                units_inserted: 10,
                provider: "model2vec",
                dimension: 256,
              },
            },
          });
        case "native.embed.relations":
          return JSON.stringify({
            ok: true,
            command: "native.embed.relations",
            data: {
              status: "succeeded",
              metrics: { duration_ms: 2, duration_us: 1950 },
              data: {
                doc_id: "DOC1",
                relations: [{ doc_id: "DOC2", score: 0.79, unit_count: 14 }],
              },
            },
          });
        default:
          return JSON.stringify({ ok: false });
      }
    });

    const client = new PaperForgeClient({ transport: makeTransport({ rpc }) });

    const s = await client.nativeEmbedSearch("auc sensitivity", {
      db: "/v/embed.db",
      limit: 5,
      offset: 2,
      kind: "body",
      rewrite: true,
      mode: "hybrid",
    });
    expect(rpc).toHaveBeenCalledWith(
      expect.objectContaining({
        op: "native.embed.search",
        query: "auc sensitivity",
        db: "/v/embed.db",
        limit: 5,
        offset: 2,
        kind: "body",
        rewrite: true,
        mode: "hybrid",
      }),
      8000
    );
    expect(s?.duration_us).toBe(842);
    expect(s?.hits).toHaveLength(1);
    expect(s?.hits[0]).toMatchObject({
      doc_id: "DOC1",
      unit_id: "U1",
      page: 4,
      score: 0.88,
    });

    const idx = await client.nativeEmbedIndex({
      db: "/v/embed.db",
      input: "/v/units.jsonl",
      provider: "model2vec",
      batchSize: 32,
    });
    expect(idx).toMatchObject({
      docs_total: 5,
      units_inserted: 10,
      duration_us: 12300,
    });

    const rel = await client.nativeEmbedRelations("DOC1", {
      db: "/v/embed.db",
      limit: 3,
    });
    expect(rel).toEqual({
      doc_id: "DOC1",
      relations: [{ doc_id: "DOC2", score: 0.79, unit_count: 14 }],
      duration_ms: 2,
      duration_us: 1950,
    });
  });

  it("returns null cleanly on missing rpc, failed status, or malformed JSON", async () => {
    const noRpc = new PaperForgeClient({ transport: makeTransport() });
    expect(await noRpc.nativeEmbedSearch("q")).toBeNull();
    expect(await noRpc.nativeEmbedIndex({ db: "x.db" })).toBeNull();
    expect(await noRpc.nativeEmbedRelations("DOC1")).toBeNull();

    const failClient = new PaperForgeClient({
      transport: makeTransport({
        rpc: vi.fn(async () =>
          JSON.stringify({
            ok: true,
            data: { status: "failed", error: { code: "EMBED_ERROR" } },
          })
        ),
      }),
    });
    expect(await failClient.nativeEmbedSearch("q")).toBeNull();
    expect(await failClient.nativeEmbedIndex({ db: "x.db" })).toBeNull();
    expect(await failClient.nativeEmbedRelations("DOC1")).toBeNull();

    const badJsonClient = new PaperForgeClient({
      transport: makeTransport({
        rpc: vi.fn(async () => "{not-json"),
      }),
    });
    expect(await badJsonClient.nativeEmbedSearch("q")).toBeNull();
    expect(await badJsonClient.nativeEmbedIndex({ db: "x.db" })).toBeNull();
    expect(await badJsonClient.nativeEmbedRelations("DOC1")).toBeNull();
  });

  it("retrieve() uses native.embed.search first and maps EvidenceResultDto[] + RetrievalMetaDto", async () => {
    const execute = vi.fn(async () =>
      JSON.stringify({ ok: true, data: { matches: [] } })
    );
    const rpc = vi.fn(async () =>
      JSON.stringify({
        ok: true,
        data: {
          status: "succeeded",
          metrics: { mode_effective: "hybrid", duration_us: 610 },
          data: {
            query: "radiomics auc",
            mode: "hybrid",
            hits: [
              {
                doc_id: "P100",
                unit_id: "U42",
                kind: "figure",
                section_path: "Results > Figure 2",
                page: 6,
                block_id: "blk_9",
                text: "ROC curve comparison across cohorts.",
                score: 0.93,
                rrf_score: 0.04,
                bm25_score: 0.8,
                vec_score: 0.9,
                channels: ["bm25", "object_vec"],
                query_intent: "figure",
                metadata: {
                  title: "Radiomics Benchmark",
                  first_author: "Lin",
                  year: 2025,
                  journal: "Radiology",
                  caption_text: "Fig 2. ROC",
                  has_pdf: true,
                },
              },
            ],
          },
        },
      })
    );
    const client = new PaperForgeClient({
      transport: makeTransport({ execute, rpc }),
    });

    const matches = await client.retrieve("radiomics auc", {
      limit: 5,
      evidenceType: "object",
    });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      paper_id: "P100",
      zotero_key: "P100",
      unit_id: "U42",
      evidence_type: "figure",
      title: "Radiomics Benchmark",
      first_author: "Lin",
      year: 2025,
      journal: "Radiology",
      caption_text: "Fig 2. ROC",
      section_title: "Results > Figure 2",
      structure_path: ["Results", "Figure 2"],
      page_span: [6],
      source_block_ids: ["blk_9"],
      score: 0.93,
      has_pdf: true,
      retrieval_scores: {
        final_score: 0.93,
        rrf_score: 0.04,
        bm25_score: 0.8,
        vec_score: 0.9,
        channels: ["bm25", "object_vec"],
        query_intent: "figure",
      },
    });
    expect(client.getLastRetrievalMeta()).toEqual({
      runtimeVersion: "native-embed",
      crosslingualRetrieval: true,
      degraded: false,
    });
  });

  it("retrieve() marks bm25-only native fallback as degraded in RetrievalMetaDto", async () => {
    const client = new PaperForgeClient({
      transport: makeTransport({
        rpc: vi.fn(async () =>
          JSON.stringify({
            status: "succeeded",
            metrics: { mode_effective: "bm25" },
            data: {
              query: "nomogram",
              mode: "bm25",
              hits: [
                {
                  doc_id: "P2",
                  unit_id: "U1",
                  kind: "body",
                  section_path: "Methods",
                  text: "Nomogram constructed.",
                  score: 0.5,
                },
              ],
            },
          })
        ),
      }),
    });
    const matches = await client.retrieve("nomogram", 4);
    expect(matches).toHaveLength(1);
    expect(client.getLastRetrievalMeta()).toEqual({
      runtimeVersion: "native-embed",
      crosslingualRetrieval: false,
      degraded: true,
      degradedReason: "bm25_only_fallback",
    });
  });

  it("retrieve() falls back transparently to CLI when native returns empty, errors, or Python-only filters are set", async () => {
    const execute = vi.fn(async () =>
      JSON.stringify({
        ok: true,
        data: { matches: [{ paper_id: "CLI1", text: "from cli" }] },
      })
    );
    const rpc = vi.fn(async () =>
      JSON.stringify({
        ok: true,
        data: { status: "succeeded", data: { hits: [] } },
      })
    );
    const client = new PaperForgeClient({
      transport: makeTransport({ execute, rpc }),
    });

    // Empty native hits -> CLI fallback
    const r1 = await client.retrieve("empty native", { limit: 5 });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(r1).toEqual([{ paper_id: "CLI1", text: "from cli" }]);

    // Erroring native RPC -> CLI fallback
    rpc.mockRejectedValueOnce(new Error("EMBED_NOT_AVAILABLE"));
    const r2 = await client.retrieve("err native", { limit: 5 });
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(r2).toEqual([{ paper_id: "CLI1", text: "from cli" }]);

    // paper / domain / deep bypass native RPC directly
    rpc.mockClear();
    await client.retrieve("scoped", { paper: "P123" });
    await client.retrieve("domained", { domain: "radiology" });
    await client.retrieve("deep q", { deep: true });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("keeps SDK client surface OCR-only while exposing optional native companion bridges", () => {
    const client = new PaperForgeClient({
      transport: makeTransport(),
    }) as unknown as Record<string, unknown>;
    expect(typeof client.sdkOcrCapability).toBe("function");
    expect(client.sdkTransRun).toBeUndefined();
    expect(client.sdkFetchRun).toBeUndefined();
    expect(typeof client.nativeTransStatus).toBe("function");
    expect(typeof client.nativeFetchStatus).toBe("function");
  });

  it("sends folder_id (never colliding id) for orgFolderRename and orgFolderDelete RPCs", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const rpc = vi.fn(async (payload: Record<string, unknown>) => {
      sent.push(payload);
      if (payload.op === "org.folder.rename") {
        return JSON.stringify({
          ok: true,
          data: {
            folder: {
              id: String(payload.folder_id),
              name: String(payload.name),
              parent_id: null,
              color: "",
            },
            updated_notes: 1,
          },
        });
      }
      if (payload.op === "org.folder.delete") {
        return JSON.stringify({
          ok: true,
          data: {
            deleted_ids: [String(payload.folder_id)],
            updated_notes: 1,
          },
        });
      }
      return JSON.stringify({ ok: false });
    });

    const client = new PaperForgeClient({
      transport: makeTransport({ rpc }),
      vaultPath: "/mock/vault",
    });

    const renamed = await client.orgFolderRename({
      id: "fld_abc123",
      name: "Renamed Project",
      color: "#3b82f6",
    });
    expect(renamed?.folder.id).toBe("fld_abc123");

    const deleted = await client.orgFolderDelete("fld_abc123");
    expect(deleted?.deleted_ids).toEqual(["fld_abc123"]);

    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({
      op: "org.folder.rename",
      folder_id: "fld_abc123",
      name: "Renamed Project",
      color: "#3b82f6",
    });
    expect(sent[0]).not.toHaveProperty("id");
    expect(sent[1]).toMatchObject({
      op: "org.folder.delete",
      folder_id: "fld_abc123",
    });
    expect(sent[1]).not.toHaveProperty("id");
  });
});

describe("Fetch & WebVPN deep QA fixes (status allowlist, BibTeX, Orb, Settings Tab 5)", () => {
  it("recognizes FOUND_LOCAL, FETCHED_*, and legacy success statuses in isFetchSuccessStatus & classifyFetchOutcome", () => {
    for (const st of [
      "FOUND_LOCAL",
      "FETCHED_OA",
      "FETCHED_TDM",
      "FETCHED_INSTITUTION",
      "FETCHED_BROWSER",
      "OK",
      "SUCCESS",
      "DOWNLOADED",
      "SAVED",
      "CACHED",
      "COMPLETED",
      "WRITTEN",
    ]) {
      expect(isFetchSuccessStatus(st), st).toBe(true);
      const out = classifyFetchOutcome({
        query: "10.1000/test",
        auto_sync: true,
        synced: true,
        fetch: { status: st, source: "OA" },
      });
      expect(out.stage, st).toBe("done");
    }
    expect(isFetchSuccessStatus("NOT_FOUND")).toBe(false);
    expect(isFetchSuccessStatus("MANUAL_REQUIRED")).toBe(false);
    expect(isFetchSuccessStatus("")).toBe(false);

    // Raw English failure message gets clean Chinese fallback in statusTextZh
    const failOut = classifyFetchOutcome({
      query: "10.1000/fail",
      auto_sync: false,
      synced: false,
      fetch: {
        status: "TIMEOUT",
        error: "request timed out after 30s",
      },
    });
    expect(failOut.stage).toBe("failed");
    expect(failOut.statusTextZh).toContain("超时");
    expect(failOut.statusTextEn).toContain("timed out");

    // Brand-new paper fetched while Zotero desktop is offline shows honest offline import message and preserves localPdfPath
    const offlineNew = classifyFetchOutcome({
      query: "10.1000/offline",
      auto_sync: false,
      synced: false,
      zotero_status: "staged_locally",
      zotero_offline: true,
      local_pdf_archived: false,
      local_pdf_path: "/tmp/fetch-out/paper.pdf",
      fetch: { status: "FETCHED_OA", source: "PMC OA" },
    });
    expect(offlineNew.stage).toBe("done");
    expect(offlineNew.statusTextZh).toBe(
      "PDF 已下载（Zotero 未运行，打开 Zotero 后重试导入）"
    );
    expect(offlineNew.statusTextEn).toBe("PDF saved (open Zotero to import)");
    expect(offlineNew.localPdfPath).toBe("/tmp/fetch-out/paper.pdf");

    // Manual download URL is extracted on needs_login and paywalled failed rows
    const manual = classifyFetchOutcome({
      query: "10.1000/pay",
      auto_sync: false,
      synced: false,
      fetch: {
        status: "NOT_ENTITLED",
        manual_download: { open_url: "https://publisher.example/article/42" },
      },
    });
    expect(manual.stage).toBe("failed");
    expect(manual.manualUrl).toBe("https://publisher.example/article/42");
  });

  it("extracts doi -> eprint (arXiv) -> pmid -> pmcid -> title from BibTeX entries", () => {
    const bib = `
      @article{a1, doi = {10.1038/s41586-024-00001-x}, eprint = {2401.11111}, title = {Has DOI}}
      @misc{a2, eprint = {2405.12345}, archivePrefix = {arXiv}, title = {Has Eprint}}
      @misc{a3, eprint = {arXiv:2310.09999v2}, title = {Already Prefixed}}
      @article{a4, pmid = {38765432}, title = {Has PMID}}
      @article{a5, pmcid = {pmc10456789}, title = {Has PMCID}}
      @article{a6, title = {Fallback Title Only}}
    `;
    expect(parseFetchInputEntries(bib)).toEqual([
      "10.1038/s41586-024-00001-x",
      "arXiv:2405.12345",
      "arXiv:2310.09999v2",
      "PMID:38765432",
      "PMC10456789",
      "Fallback Title Only",
    ]);
  });

  it("Floating Orb shows 一键登录 on missing WebVPN, parses diag independently, rejects false network_mode=webvpn, and wires manualUrl button", async () => {
    const mount = document.createElement("div");
    document.body.appendChild(mount);
    const onOpenChrome = vi.fn();
    const loginMock = vi.fn(async () => ({ launched: true, kind: "webvpn" }));
    const fetchRunMock = vi.fn(async () => ({
      query: "10.1000/paywall",
      auto_sync: false,
      synced: false,
      fetch: {
        status: "MANUAL_REQUIRED",
        title: "Paywalled Study",
        manual_download: { open_url: "https://journal.example/pdf/99" },
      },
    }));
    const fakeClient = {
      nativeFetchStatus: vi.fn(async () => null),
      nativeFetchDiagnostics: vi.fn(async () => ({
        available: true,
        network_mode: "webvpn",
        webvpn_base: "https://webvpn.zju.edu.cn",
        webvpn_valid: false,
        chrome_ready: true,
        details: { webvpn_state: "missing" },
      })),
      nativeFetchLogin: loginMock,
      nativeFetchRun: fetchRunMock,
    } as unknown as PaperForgeClient;

    const orb = new PaperForgeFloatingOrb({
      container: mount,
      isZh: true,
      getClient: () => fakeClient,
      onOpenChrome,
    });
    orb.openPopover("fetch");

    await vi.waitFor(() => {
      const btn = mount.querySelector<HTMLButtonElement>(
        '[data-pf-testid="floating-orb-webvpn-login"]'
      );
      expect(btn).not.toBeNull();
      expect(btn?.textContent).toContain("一键登录");
    });

    mount
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="floating-orb-webvpn-login"]'
      )!
      .click();
    expect(loginMock).toHaveBeenCalledWith("webvpn");

    // Submit a paywalled DOI and verify the clickable "打开原文" button passes manualUrl to onOpenChrome
    const input = mount.querySelector<HTMLTextAreaElement>(
      '[data-pf-testid="floating-orb-fetch-input"]'
    )!;
    input.value = "10.1000/paywall";
    mount
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="floating-orb-fetch-submit"]'
      )!
      .click();

    await vi.waitFor(() => {
      const openBtn = mount.querySelector<HTMLButtonElement>(
        '[data-pf-testid="floating-orb-fetch-queue"] .pf-orb-inline-link'
      );
      expect(openBtn).not.toBeNull();
      expect(openBtn?.textContent).toBe("打开原文");
      openBtn!.click();
    });
    expect(onOpenChrome).toHaveBeenCalledWith("https://journal.example/pdf/99");

    orb.destroy();
    mount.remove();
  });

  it("Settings Tab 5 distinguishes unconfigured vs missing WebVPN, fails closed on null login, and syncs bidirectionally", async () => {
    const mount = document.createElement("div");
    document.body.appendChild(mount);

    let diagResponse: Record<string, unknown> = {
      available: true,
      network_mode: "direct",
      webvpn_valid: false,
      chrome_ready: true,
      details: { webvpn_state: "unconfigured", institution_enabled: false },
    };
    const nativeFetchDiagnostics = vi.fn(async () => diagResponse);
    const nativeFetchLogin = vi.fn(async () => null);
    const nativeFetchConfigure = vi.fn(async () => ({ ok: true }));
    const cli = {
      nativeFetchDiagnostics,
      nativeFetchSchools: vi.fn(async () => ({ schools: [] })),
      nativeFetchLogin,
      nativeFetchConfigure,
    } as unknown as PaperForgeClient;

    const host: V21SettingsHost = {
      isZh: true,
      settings: {} as V21SettingsHost["settings"],
      getClient: () => cli,
      getCachedCollections: () => [],
      persistSetting: vi.fn(async () => undefined),
      renderAppearanceBody: () => {},
      renderSetupGuideBody: () => {},
    } as unknown as V21SettingsHost;

    renderV21FetchTab(mount, host);

    // 1. unconfigured -> falls through to "直连 / 开放获取", NOT "未登录 WebVPN"
    await vi.waitFor(() => {
      expect(
        mount.querySelector('[data-pf-testid="v21-fetch-companion-status"]')
          ?.textContent
      ).toBe("直连 / 开放获取");
    });

    // 2. nativeFetchLogin returning null must NEVER be treated as launched
    mount
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="v21-fetch-chrome-login-btn"]'
      )!
      .click();
    await vi.waitFor(() => {
      expect(
        mount.querySelector('[data-pf-testid="v21-fetch-login-status"]')
          ?.textContent
      ).toContain("未能启动 Chrome");
    });

    // 3. External paperforge:fetch-status-changed (e.g. from Floating Orb) live-updates Tab 5!
    diagResponse = {
      available: true,
      network_mode: "direct",
      school_id: "zju",
      webvpn_base: "https://webvpn.zju.edu.cn",
      webvpn_valid: false,
      chrome_ready: true,
      details: { webvpn_state: "missing", institution_enabled: true },
    };
    window.dispatchEvent(new CustomEvent("paperforge:fetch-status-changed"));
    await vi.waitFor(() => {
      expect(
        mount.querySelector('[data-pf-testid="v21-fetch-companion-status"]')
          ?.textContent
      ).toBe("未登录 WebVPN");
    });

    // 4. Changing institution_mode calls nativeFetchConfigure and refreshes diagnostics + broadcasts event
    const eventSpy = vi.fn();
    window.addEventListener("paperforge:fetch-status-changed", eventSpy);
    const webvpnModeBtn = mount.querySelector<HTMLButtonElement>(
      '[data-pf-testid="v21-fetch-inst-mode-seg-webvpn"]'
    );
    if (webvpnModeBtn) {
      webvpnModeBtn.click();
      await vi.waitFor(() => {
        expect(nativeFetchConfigure).toHaveBeenCalledWith({
          institution_mode: "webvpn",
        });
        expect(eventSpy).toHaveBeenCalled();
      });
    }
    window.removeEventListener("paperforge:fetch-status-changed", eventSpy);

    mount.remove();
  });
});
