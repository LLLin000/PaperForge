#!/usr/bin/env node
/**
 * Cross-platform CI Companion Binary Installer (Single Source of Truth).
 *
 * Compiles and invokes the plugin's ACTUAL `ensureAllCompanionBinaries()` from
 * `paperforge/plugin/src/services/companion-bins.ts` so CI:
 *   1. Uses the exact pinned tags, asset names, and SHA-256 verification rules
 *      shipped to end users (zero duplicated version constants in YAML);
 *   2. Exercises the real `.zip` / `.tar.gz` / `pdfium` extraction logic on
 *      Windows, macOS, and Linux;
 *   3. Authenticates GitHub HTTPS requests via `GITHUB_TOKEN` when present to
 *      eliminate unauthenticated rate-limit flakes.
 *
 * Usage:
 *   node scripts/ci_install_companions.mjs --home <isolated_home_dir>
 */

import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const esbuild = require(path.join(REPO_ROOT, "paperforge", "plugin", "node_modules", "esbuild"));

function parseArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 ? process.argv[idx + 1] : null;
}

function httpsGetWithAuth(url, maxRedirects = 6, timeoutMs = 120_000, maxBytes = 160 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const token = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "").trim();
    const headers = {
      "User-Agent": "PaperForge-CI-CompanionInstaller/1.0",
      Accept: "application/octet-stream, */*",
    };
    if (token && /^https:\/\/(api\.)?github\.com\//i.test(url)) {
      headers.Authorization = `Bearer ${token}`;
    }
    const req = https.get(url, { headers, timeout: timeoutMs }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location && maxRedirects > 0) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        httpsGetWithAuth(nextUrl, maxRedirects - 1, timeoutMs, maxBytes).then(resolve, reject);
        return;
      }
      if (status < 200 || status >= 300) {
        res.resume();
        reject(new Error(`HTTP ${status} fetching ${url}`));
        return;
      }
      const chunks = [];
      let total = 0;
      res.on("data", (c) => {
        total += c.length;
        if (total > maxBytes) {
          req.destroy(new Error(`Response exceeded ${maxBytes} bytes for ${url}`));
          return;
        }
        chunks.push(c);
      });
      res.on("end", () => resolve(Buffer.concat(chunks)));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error(`Timeout fetching ${url}`)));
    req.on("error", reject);
  });
}

async function main() {
  const homeDir = parseArg("--home");
  if (!homeDir) {
    console.error("Usage: node scripts/ci_install_companions.mjs --home <dir>");
    process.exit(2);
  }
  const absHome = path.resolve(homeDir);
  fs.mkdirSync(absHome, { recursive: true });
  if (!process.env.PAPERFORGE_PREFER_CN_MIRROR) {
    process.env.PAPERFORGE_PREFER_CN_MIRROR = "0";
  }

  const outBundle = path.join(absHome, ".ci-companion-bins.cjs");
  await esbuild.build({
    entryPoints: [path.join(REPO_ROOT, "paperforge", "plugin", "src", "services", "companion-bins.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: outBundle,
    logLevel: "silent",
  });

  const mod = require(outBundle);
  const errors = [];
  const results = await mod.ensureAllCompanionBinaries({
    home: absHome,
    useRemoteTtl: false,
    fetchChecksumBuffer: (url) => httpsGetWithAuth(url, 6, 30_000, 512 * 1024),
    logger: (level, msg) => {
      if (level === "error") errors.push(msg);
      console.log(`[companion:${level}] ${msg}`);
    },
  });

  try {
    fs.unlinkSync(outBundle);
  } catch {}

  const binDir = path.join(absHome, ".paperforge", "bin");
  const missing = [];
  for (const name of mod.COMPANION_BINARY_NAMES) {
    const p = results[name];
    if (!p || !fs.existsSync(p)) {
      missing.push(name);
    } else {
      console.log(`[PASS] Installed ${name} -> ${p} (${(fs.statSync(p).size / (1024 * 1024)).toFixed(1)} MiB)`);
    }
  }

  const pdfiumName =
    process.platform === "win32"
      ? "pdfium.dll"
      : process.platform === "darwin"
        ? "libpdfium.dylib"
        : "libpdfium.so";
  const pdfiumPath = path.join(binDir, pdfiumName);
  if (!fs.existsSync(pdfiumPath)) {
    missing.push(pdfiumName);
  } else {
    console.log(`[PASS] Extracted ${pdfiumName} -> ${pdfiumPath} (${(fs.statSync(pdfiumPath).size / (1024 * 1024)).toFixed(1)} MiB)`);
  }

  if (missing.length > 0) {
    console.error(`[FAIL] Missing companion artifacts in ${binDir}: ${missing.join(", ")}`);
    if (errors.length > 0) console.error("Errors:\n" + errors.join("\n"));
    process.exit(1);
  }

  console.log(`[PASS] All 4 companion binaries + ${pdfiumName} verified in ${binDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
