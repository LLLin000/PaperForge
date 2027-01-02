/**
 * DiagnosticsBundle — Zero-dependency redacted ZIP packager for support bundles.
 *
 * Uses Node `zlib.deflateRawSync` + a standard IEEE CRC-32 table to emit valid
 * ZIP archives (`PK\x03\x04`, `PK\x01\x02`, `PK\x05\x06`) with UTF-8 filenames.
 * Every text/JSON payload is passed through `runtime-logger` redaction before
 * entering the archive.
 */

import * as zlib from "zlib";
import { redactSensitiveObject, redactSensitiveText } from "./runtime-logger";

export interface DiagnosticsBundleInput {
  reportMarkdown: string;
  summaryJson: Record<string, unknown>;
  logsText: string;
  screenshotBytes?: Uint8Array | null;
  screenshotExt?: "png" | "jpg" | "webp";
  extraFiles?: Array<{ name: string; data: Uint8Array }>;
}

export interface DiagnosticsBundleResult {
  zipBytes: Uint8Array;
  filename: string;
  fileNames: string[];
  previewMarkdown: string;
  totalBytes: number;
}

const MAX_LOGS_TEXT_BYTES = 2 * 1024 * 1024;
const TEXT_EXT_RE = /\.(?:txt|md|json|jsonl|log)$/i;

// Precomputed CRC-32 table (IEEE 802.3 polynomial 0xEDB88320)
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getFullYear());
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime =
    ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

function sanitizeZipEntryName(raw: string, fallbackIndex: number): string {
  const normalized = String(raw ?? "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .split("/")
    .filter((seg) => seg && seg !== "." && seg !== "..")
    .join("/");
  return normalized || `file-${fallbackIndex}.bin`;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function formatBundleTimestamp(date: Date): string {
  return (
    `${date.getFullYear()}` +
    `${pad2(date.getMonth() + 1)}` +
    `${pad2(date.getDate())}` +
    "-" +
    `${pad2(date.getHours())}` +
    `${pad2(date.getMinutes())}` +
    `${pad2(date.getSeconds())}`
  );
}

/**
 * Pure zero-dependency ZIP archive encoder supporting UTF-8 filenames and
 * DEFLATE compression (falling back to STORE when smaller or empty).
 */
export function buildDiagnosticsZip(
  files: Array<{ name: string; data: Uint8Array }>
): Uint8Array {
  const { dosTime, dosDate } = toDosDateTime(new Date());
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (let i = 0; i < files.length; i++) {
    const entryName = sanitizeZipEntryName(files[i].name, i + 1);
    const nameBuf = Buffer.from(entryName, "utf-8");
    const rawBuf = Buffer.from(
      files[i].data.buffer,
      files[i].data.byteOffset,
      files[i].data.byteLength
    );
    const checksum = crc32(rawBuf);

    let method = 0; // STORE
    let payload: Buffer = rawBuf;
    if (rawBuf.length > 0) {
      const deflated = zlib.deflateRawSync(rawBuf);
      if (deflated.length < rawBuf.length) {
        method = 8; // DEFLATE
        payload = deflated;
      }
    }

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // PK\x03\x04
    localHeader.writeUInt16LE(20, 4); // version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // general purpose bit flag (UTF-8)
    localHeader.writeUInt16LE(method, 8); // compression method
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18); // compressed size
    localHeader.writeUInt32LE(rawBuf.length, 22); // uncompressed size
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localParts.push(localHeader, nameBuf, payload);

    // Central directory header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // PK\x01\x02
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed to extract
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal file attrs
    centralHeader.writeUInt32LE(0, 38); // external file attrs
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // PK\x05\x06
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk where central dir starts
  eocd.writeUInt16LE(files.length, 8); // entries on this disk
  eocd.writeUInt16LE(files.length, 10); // total entries
  eocd.writeUInt32LE(centralDirBuf.length, 12); // central dir size
  eocd.writeUInt32LE(offset, 16); // central dir offset
  eocd.writeUInt16LE(0, 20); // comment length

  const archive = Buffer.concat([...localParts, centralDirBuf, eocd]);
  return new Uint8Array(archive.buffer, archive.byteOffset, archive.byteLength);
}

/**
 * Collect a safe, redacted environment snapshot for support diagnostics.
 */
export function collectRedactedEnvironmentSummary(opts: {
  pluginVersion: string;
  daemonVersion?: string | null;
  obsidianVersion?: string | null;
  platform?: string;
  arch?: string;
  ocrConfigured?: boolean;
  ocrEngine?: string;
  fetchMode?: string;
  vaultNoteCount?: number;
  hasErrors?: boolean;
}): Record<string, unknown> {
  const raw: Record<string, unknown> = {
    generated_at: new Date().toISOString(),
    plugin_version: opts.pluginVersion,
    daemon_version: opts.daemonVersion ?? null,
    obsidian_version: opts.obsidianVersion ?? null,
    platform: opts.platform ?? process.platform,
    arch: opts.arch ?? process.arch,
    ocr_configured: Boolean(opts.ocrConfigured),
    ocr_engine: opts.ocrEngine ?? "native_pdf",
    fetch_mode: opts.fetchMode ?? "auto",
    vault_note_count:
      typeof opts.vaultNoteCount === "number" ? opts.vaultNoteCount : null,
    has_errors: Boolean(opts.hasErrors),
  };
  return redactSensitiveObject(raw);
}

/**
 * Extract a compact, redacted summary of daemon diagnostics for `summary.json`
 * so the full `daemon-diagnostics.json` payload is never duplicated inside it.
 */
export function buildCompactDaemonSummary(
  daemonData: Record<string, unknown>
): Record<string, unknown> {
  const recentErrors = daemonData.recent_errors;
  const recentErrorCount = Array.isArray(recentErrors)
    ? recentErrors.length
    : typeof daemonData.recent_error_count === "number" &&
        Number.isFinite(daemonData.recent_error_count)
      ? Math.max(0, Math.floor(daemonData.recent_error_count))
      : 0;

  const vaultStats =
    daemonData.vault_stats && typeof daemonData.vault_stats === "object"
      ? (daemonData.vault_stats as Record<string, unknown>)
      : null;
  const paperCount =
    vaultStats &&
    typeof vaultStats.paper_count === "number" &&
    Number.isFinite(vaultStats.paper_count)
      ? vaultStats.paper_count
      : null;

  let companionsReady = 0;
  if (
    typeof daemonData.companions_ready === "number" &&
    Number.isFinite(daemonData.companions_ready)
  ) {
    companionsReady = Math.max(0, Math.floor(daemonData.companions_ready));
  } else if (
    daemonData.companions &&
    typeof daemonData.companions === "object"
  ) {
    for (const val of Object.values(
      daemonData.companions as Record<string, unknown>
    )) {
      if (val && typeof val === "object") {
        const rec = val as Record<string, unknown>;
        if (rec.installed === true && rec.executable === true) {
          companionsReady += 1;
        }
      }
    }
  }

  return redactSensitiveObject({
    daemon_version:
      typeof daemonData.daemon_version === "string"
        ? daemonData.daemon_version
        : null,
    os: typeof daemonData.os === "string" ? daemonData.os : null,
    arch: typeof daemonData.arch === "string" ? daemonData.arch : null,
    recent_error_count: recentErrorCount,
    paper_count: paperCount,
    companions_ready: companionsReady,
  });
}

function truncateTailUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf-8");
  if (buf.length <= maxBytes) return text;
  const sliced = buf.subarray(buf.length - maxBytes);
  return `...[TRUNCATED OLDER LOGS]...\n${sliced.toString("utf-8")}`;
}

/**
 * Build a redacted diagnostics ZIP bundle containing `report.md`,
 * `summary.json`, `logs.txt`, optional `screenshot.<ext>`, and optional extras.
 */
export function buildDiagnosticsBundle(
  input: DiagnosticsBundleInput
): DiagnosticsBundleResult {
  const redactedReport = redactSensitiveText(input.reportMarkdown || "");
  const redactedSummary = redactSensitiveObject(input.summaryJson || {});
  const summaryText = JSON.stringify(redactedSummary, null, 2);
  const redactedLogsRaw = redactSensitiveText(input.logsText || "");
  const redactedLogs = truncateTailUtf8(redactedLogsRaw, MAX_LOGS_TEXT_BYTES);

  const entries: Array<{ name: string; data: Uint8Array }> = [
    { name: "report.md", data: Buffer.from(redactedReport, "utf-8") },
    { name: "summary.json", data: Buffer.from(summaryText, "utf-8") },
    { name: "logs.txt", data: Buffer.from(redactedLogs, "utf-8") },
  ];

  if (input.screenshotBytes && input.screenshotBytes.byteLength > 0) {
    const ext = input.screenshotExt ?? "png";
    entries.push({
      name: `screenshot.${ext}`,
      data: input.screenshotBytes,
    });
  }

  if (Array.isArray(input.extraFiles)) {
    for (let i = 0; i < input.extraFiles.length; i++) {
      const f = input.extraFiles[i];
      if (!f || !f.name || !f.data) continue;
      const safeName = sanitizeZipEntryName(f.name, i + 1);
      if (TEXT_EXT_RE.test(safeName)) {
        const txt = Buffer.from(
          f.data.buffer,
          f.data.byteOffset,
          f.data.byteLength
        ).toString("utf-8");
        entries.push({
          name: safeName,
          data: Buffer.from(redactSensitiveText(txt), "utf-8"),
        });
      } else {
        entries.push({ name: safeName, data: f.data });
      }
    }
  }

  const zipBytes = buildDiagnosticsZip(entries);
  const fileNames = entries.map((e) => e.name);
  const filename = `paperforge-diagnostics-${formatBundleTimestamp(new Date())}.zip`;

  const previewLines: string[] = [
    "# PaperForge 诊断包预览（已自动脱敏）",
    "",
    `- 文件名：\`${filename}\``,
    `- 包含文件：${fileNames.map((n) => `\`${n}\``).join("、")}`,
    `- 压缩后大小：${zipBytes.byteLength} bytes`,
    "",
    "## 环境摘要",
    "```json",
    summaryText,
    "```",
  ];
  if (redactedReport.trim()) {
    previewLines.push("", "## 诊断报告", redactedReport.trim());
  }

  return {
    zipBytes,
    filename,
    fileNames,
    previewMarkdown: redactSensitiveText(previewLines.join("\n")),
    totalBytes: zipBytes.byteLength,
  };
}
