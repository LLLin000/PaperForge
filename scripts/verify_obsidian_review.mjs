import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const scannerDir =
  process.env.PF_OBSIDIAN_SCANNER_DIR ||
  path.join(os.tmpdir(), "paperforge-obsidian-review-041");

const REQUIRED_PLUGIN_VERSION = "0.4.1";

function isScannerInstalled(dir) {
  try {
    const pluginPkgPath = path.join(
      dir,
      "node_modules",
      "eslint-plugin-obsidianmd",
      "package.json"
    );
    const eslintPkgPath = path.join(dir, "node_modules", "eslint", "package.json");
    if (!fs.existsSync(pluginPkgPath) || !fs.existsSync(eslintPkgPath)) {
      return false;
    }
    const pkg = JSON.parse(fs.readFileSync(pluginPkgPath, "utf8"));
    return pkg.version === REQUIRED_PLUGIN_VERSION;
  } catch {
    return false;
  }
}

function ensureScanner() {
  fs.mkdirSync(scannerDir, { recursive: true });
  if (!isScannerInstalled(scannerDir)) {
    console.log(
      `Installing eslint-plugin-obsidianmd@${REQUIRED_PLUGIN_VERSION} scanner into ${scannerDir}...`
    );
    fs.writeFileSync(
      path.join(scannerDir, "package.json"),
      JSON.stringify(
        {
          private: true,
          type: "module",
          // Pin the @typescript-eslint monorepo packages to the exact version
          // of typescript-eslint so CI never hits ETARGET during upstream
          // partial publishes (e.g. scope-manager@8.77.0).
          overrides: {
            "@typescript-eslint/eslint-plugin": "8.50.0",
            "@typescript-eslint/parser": "8.50.0",
            "@typescript-eslint/project-service": "8.50.0",
            "@typescript-eslint/scope-manager": "8.50.0",
            "@typescript-eslint/tsconfig-utils": "8.50.0",
            "@typescript-eslint/type-utils": "8.50.0",
            "@typescript-eslint/types": "8.50.0",
            "@typescript-eslint/typescript-estree": "8.50.0",
            "@typescript-eslint/utils": "8.50.0",
            "@typescript-eslint/visitor-keys": "8.50.0",
          },
        },
        null,
        2
      ) + "\n",
      "utf8"
    );
    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    const installRes = spawnSync(
      npmCmd,
      [
        "install",
        "--no-audit",
        "--no-fund",
        "--no-save",
        "eslint@9.39.2",
        `eslint-plugin-obsidianmd@${REQUIRED_PLUGIN_VERSION}`,
        "typescript-eslint@8.50.0",
        "typescript@5.9.3",
      ],
      {
        cwd: scannerDir,
        stdio: "inherit",
        shell: process.platform === "win32",
      }
    );
    if (installRes.status !== 0) {
      throw new Error(
        `Failed to install Obsidian review scanner dependencies (status=${installRes.status}, error=${installRes.error?.message ?? "none"})`
      );
    }
  }

  const configPath = path.join(scannerDir, "eslint.obsidian-review-041.mjs");
  const configSource = `import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
  globalIgnores([
    "main.js",
    "paperforge/plugin/main.js",
    "**/*.min.js",
    "**/{dist,build,out,release}/**/*.{js,cjs,mjs,jsx}",
    "node_modules",
    "paperforge/plugin/node_modules/**",
    "paperforge/plugin/.obsidian-cache/**",
    "paperforge/plugin/prototypes/**",
    "dist", "build", "pkg", "test-vault", ".obsidian", "**/.obsidian/**",
    "esbuild.config.mjs", "version-bump.mjs",
    "**/*.test.*", "**/*.tests.*", "**/*.spec.*", "**/*.specs.*",
    "**/test/**", "**/tests/**", "**/__tests__/**", "**/mocks/**", "**/__mocks__/**",
    "**/*.cjs", "**/*.mjs", "**/*.cts", "**/*.mts",
    "**/vite*", "**/scripts/**", "**/docs/**",
    "**/i18n/**", "**/i18next/**", "**/locale/**", "**/locales/**", "**/translations/**", "**/l10n/**",
    ".pnpm-store", "**/testUtils**", "automation/**", "**/e2e/**", "**/e2e-tests/**", "**/*.e2e.*",
    "**/wdio.conf.*", "**/wdio.*.conf.*", "**/playwright.config.*",
    ".worktrees/**", ".work/**", ".tmp/**",
    ".opencode/**", ".open-design/**", ".planning/**", ".ai-bridge/**", ".superpowers/**",
    "project/**", "project-memory/**", "project_memory_panel/**",
  ]),
  ...obsidianmd.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: process.cwd(),
      },
    },
  },
]);
`;
  fs.writeFileSync(configPath, configSource, "utf8");
  return configPath;
}

function clearObsidianPluginCache() {
  // 0.6.0 and 0.4.1 share node_modules/.cache/eslint-plugin-obsidianmd/since-map.json
  // with incompatible schemas; wipe before and after so neither version corrupts the other.
  for (const cachePath of [
    path.join(repoRoot, "node_modules", ".cache", "eslint-plugin-obsidianmd"),
    path.join(
      repoRoot,
      "paperforge",
      "plugin",
      "node_modules",
      ".cache",
      "eslint-plugin-obsidianmd"
    ),
  ]) {
    fs.rmSync(cachePath, { recursive: true, force: true });
  }
}

function isBlockingRule(ruleId) {
  if (!ruleId) return false;
  return (
    ruleId.startsWith("obsidianmd/") ||
    ruleId === "no-eval" ||
    ruleId.startsWith("no-unsanitized/")
  );
}

const configPath = ensureScanner();
const eslintBinJs = path.join(scannerDir, "node_modules", "eslint", "bin", "eslint.js");
const tempJsonPath = path.join(
  os.tmpdir(),
  `pf-obsidian-review-${process.pid}-${Date.now()}.json`
);

clearObsidianPluginCache();
try {
  const result = spawnSync(
    process.execPath,
    [
      eslintBinJs,
      "--no-config-lookup",
      "--config",
      configPath,
      "--format",
      "json",
      "--output-file",
      tempJsonPath,
      ".",
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }
  );

  if (result.status !== 0 && result.status !== 1) {
    if (result.stdout) console.error(result.stdout);
    if (result.stderr) console.error(result.stderr);
    console.error(
      `ERROR: Obsidian review 0.4.1 ESLint exited unexpectedly with status=${result.status} (signal=${result.signal ?? "none"}).`
    );
    process.exit(1);
  }

  if (!fs.existsSync(tempJsonPath)) {
    if (result.stderr) console.error(result.stderr);
    console.error("ERROR: ESLint did not write JSON report output.");
    process.exit(1);
  }

  const report = JSON.parse(fs.readFileSync(tempJsonPath, "utf8"));
  if (!Array.isArray(report) || report.length === 0) {
    console.error("ERROR: ESLint JSON report was empty or malformed.");
    process.exit(1);
  }

  let fatals = 0;
  let totalWarnings = 0;
  const fatalMessages = [];
  const blockingErrors = [];

  for (const fileResult of report) {
    const relPath = path.relative(repoRoot, fileResult.filePath || "");
    for (const msg of fileResult.messages || []) {
      if (msg.fatal) {
        fatals++;
        fatalMessages.push(`${relPath}:${msg.line ?? 0} [fatal] ${msg.message}`);
      }
      if (msg.severity === 2 && isBlockingRule(msg.ruleId)) {
        blockingErrors.push(
          `${relPath}:${msg.line ?? 0} [${msg.ruleId}] ${msg.message}`
        );
      } else if (msg.severity === 1) {
        totalWarnings++;
      }
    }
  }

  console.log(
    `Obsidian review 0.4.1 scan: files=${report.length} fatals=${fatals} blockingErrors=${blockingErrors.length} totalWarnings=${totalWarnings}`
  );

  if (fatals > 0 || blockingErrors.length > 0) {
    for (const line of [...fatalMessages, ...blockingErrors]) {
      console.error(`  ${line}`);
    }
    process.exit(1);
  }
} finally {
  fs.rmSync(tempJsonPath, { force: true });
  clearObsidianPluginCache();
}
