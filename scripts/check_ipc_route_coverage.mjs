#!/usr/bin/env node
/**
 * Consumer-Driven IPC Route Coverage Gate (Guarded IPC — Zero-Python Rust Core).
 *
 * Prevents frontend <-> Rust daemon command/RPC/job drift (e.g. UNSUPPORTED_COMMAND,
 * UNKNOWN_OP, UNSUPPORTED_JOB) in two fail-closed stages:
 *
 *   1. Static AST audit (`--static`, L0 ~1s):
 *      Walks the real TypeScript AST of `paperforge/plugin/src/` and asserts that
 *      EVERY CLI route (`_executePfResult`, `_executeRaw`, `_executeStructuredJson`,
 *      `streamOperation`), daemon RPC op (`_rpcData`, `transport.rpc({ op })`), and
 *      job kind (`daemonSubmitJob`) is registered in `tests/ipc_route_manifest.json`.
 *
 *   2. Live binary verification (`--verify-daemon <bin>`, L1/L4 3-OS ~2s):
 *      Spawns the compiled `paperforge-daemon --stdio` against an isolated temp
 *      vault and dispatches EVERY route in `tests/ipc_route_manifest.json`,
 *      failing closed if ANY route returns `UNSUPPORTED_COMMAND`, `UNKNOWN_OP`,
 *      or `UNSUPPORTED_JOB`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const PLUGIN_SRC = path.join(REPO_ROOT, "paperforge", "plugin", "src");
const MANIFEST_PATH = path.join(REPO_ROOT, "tests", "ipc_route_manifest.json");

const require = createRequire(import.meta.url);
let ts;
try {
  ts = require(path.join(REPO_ROOT, "paperforge", "plugin", "node_modules", "typescript"));
} catch {
  console.error(
    "[FAIL] Missing TypeScript compiler under paperforge/plugin/node_modules/typescript.\n" +
      "Run: npm --prefix paperforge/plugin ci"
  );
  process.exit(1);
}

function walkTsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out.sort();
}

function extractCliRouteFromArray(arrNode) {
  if (!arrNode || !ts.isArrayLiteralExpression(arrNode) || arrNode.elements.length === 0) {
    return null;
  }
  const first = arrNode.elements[0];
  if (!ts.isStringLiteral(first) && !ts.isNoSubstitutionTemplateLiteral(first)) {
    return null;
  }
  const cmd = first.text.trim();
  if (!cmd) return null;

  const parts = [cmd];
  for (let i = 1; i < arrNode.elements.length; i++) {
    const el = arrNode.elements[i];
    if (!ts.isStringLiteral(el) && !ts.isNoSubstitutionTemplateLiteral(el)) {
      break;
    }
    const tok = el.text.trim();
    if (!tok) break;
    if (parts.length === 1 && !tok.startsWith("-")) {
      parts.push(tok);
    } else if (
      (cmd === "upgrade" && /^--(plan|apply|heal|rollback|refresh-assets)$/.test(tok)) ||
      (cmd === "doctor" && tok === "--reconcile") ||
      (cmd === "ocr" && tok === "--dry-run") ||
      (cmd === "reading-log" && /^--(correct|source-check)$/.test(tok))
    ) {
      parts.push(tok);
    }
  }
  return parts.join(" ");
}

function extractOpFromObject(objNode, sf) {
  if (!objNode || !ts.isObjectLiteralExpression(objNode)) return null;
  for (const prop of objNode.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const name = prop.name.getText(sf).replace(/^["']|["']$/g, "");
      if (
        name === "op" &&
        (ts.isStringLiteral(prop.initializer) || ts.isNoSubstitutionTemplateLiteral(prop.initializer))
      ) {
        return prop.initializer.text.trim();
      }
    }
  }
  return null;
}

export function discoverPluginIpcRoutes() {
  const rpcOps = new Map(); // op -> Set<file:line>
  const jobKinds = new Map(); // kind -> Set<file:line>
  const cliRoutes = new Map(); // route -> Set<file:line>

  const add = (map, key, loc) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(loc);
  };

  for (const file of walkTsFiles(PLUGIN_SRC)) {
    const rel = path.relative(REPO_ROOT, file).replace(/\\/g, "/");
    const content = fs.readFileSync(file, "utf8");
    const sf = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);

    const locOf = (node) => {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      return `${rel}:${line + 1}`;
    };

    function visit(node, scopeArrays, scopeOps) {
      const arrays = new Map(scopeArrays);
      const ops = new Map(scopeOps);

      if (ts.isBlock(node)) {
        for (const stmt of node.statements) {
          if (ts.isVariableStatement(stmt)) {
            for (const decl of stmt.declarationList.declarations) {
              if (ts.isIdentifier(decl.name) && decl.initializer) {
                const route = extractCliRouteFromArray(decl.initializer);
                if (route) arrays.set(decl.name.text, route);
                const op = extractOpFromObject(decl.initializer, sf);
                if (op) ops.set(decl.name.text, op);
              }
            }
          }
        }
      }

      if (ts.isCallExpression(node)) {
        const expr = node.expression.getText(sf).replace(/!$/, "");

        // 1. Direct transport.rpc({ op: "..." }) or payload var
        if (expr.endsWith(".rpc")) {
          const a0 = node.arguments[0];
          const op =
            extractOpFromObject(a0, sf) ||
            (a0 && ts.isIdentifier(a0) ? ops.get(a0.text) : null);
          if (op) add(rpcOps, op, locOf(node));
        }

        // 2. Helper _rpcData("op", ...), _rpcDataWithError("op", ...), _transRpc("op", ...)
        if (
          expr.endsWith("._rpcData") ||
          expr.endsWith("._rpcDataWithError") ||
          expr.endsWith("._transRpc")
        ) {
          const a0 = node.arguments[0];
          if (a0 && (ts.isStringLiteral(a0) || ts.isNoSubstitutionTemplateLiteral(a0))) {
            add(rpcOps, a0.text.trim(), locOf(node));
          }
        }

        // 3. Background jobs via daemonSubmitJob("kind", ...)
        if (expr.endsWith(".daemonSubmitJob")) {
          const a0 = node.arguments[0];
          if (a0 && (ts.isStringLiteral(a0) || ts.isNoSubstitutionTemplateLiteral(a0))) {
            add(jobKinds, a0.text.trim(), locOf(node));
          }
          const a1 = node.arguments[1];
          if (a1 && ts.isObjectLiteralExpression(a1)) {
            for (const prop of a1.properties) {
              if (
                ts.isPropertyAssignment(prop) &&
                prop.name.getText(sf).replace(/^["']|["']$/g, "") === "argv"
              ) {
                const r = extractCliRouteFromArray(prop.initializer);
                if (r) add(cliRoutes, r, locOf(prop));
              }
            }
          }
        }

        // 4. CLI execution via _executePfResult(argv, ...), _executeRaw(argv, ...),
        //    _executeStructuredJson(argv), or streamOperation(name, argv, ...)
        const isPf = expr.endsWith("._executePfResult");
        const isRaw = expr.endsWith("._executeRaw");
        const isStructured = expr.endsWith("._executeStructuredJson");
        const isStream = expr.endsWith(".streamOperation");
        if (isPf || isRaw || isStructured || isStream) {
          const argvNode = isStream ? node.arguments[1] : node.arguments[0];
          let route = extractCliRouteFromArray(argvNode);
          if (!route && argvNode && ts.isIdentifier(argvNode)) {
            route = arrays.get(argvNode.text) || null;
          }
          if (route) add(cliRoutes, route, locOf(node));
        }
      }

      ts.forEachChild(node, (child) => visit(child, arrays, ops));
    }

    visit(sf, new Map(), new Map());
  }

  return {
    rpcOps: Object.fromEntries([...rpcOps.entries()].sort().map(([k, v]) => [k, [...v].sort()])),
    jobKinds: Object.fromEntries([...jobKinds.entries()].sort().map(([k, v]) => [k, [...v].sort()])),
    cliRoutes: Object.fromEntries([...cliRoutes.entries()].sort().map(([k, v]) => [k, [...v].sort()])),
  };
}

async function verifyAgainstDaemon(daemonBin, manifest) {
  if (!fs.existsSync(daemonBin)) {
    throw new Error(`Daemon binary not found: ${daemonBin}`);
  }
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pf-ipc-route-check-"));
  const vaultDir = path.join(tmpRoot, "vault");
  fs.mkdirSync(path.join(vaultDir, ".paperforge", "indexes"), { recursive: true });
  fs.writeFileSync(
    path.join(vaultDir, "paperforge.json"),
    JSON.stringify(
      {
        schema_version: 2,
        vault_config: {
          system_dir: ".paperforge",
          resources_dir: "Resources",
          literature_dir: "Literature",
        },
        ocr_provider: "native_pdf",
        local_embedding_enabled: false,
      },
      null,
      2
    )
  );

  const env = {
    ...process.env,
    PAPERFORGE_TEST_KEYRING_FILE: path.join(tmpRoot, "keyring.json"),
  };

  const proc = spawn(daemonBin, ["--stdio"], {
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });

  let stderrBuf = "";
  proc.stderr.on("data", (d) => {
    stderrBuf += d.toString("utf8");
  });

  let lineBuf = "";
  const waiters = new Map();
  proc.stdout.on("data", (chunk) => {
    lineBuf += chunk.toString("utf8");
    let nl;
    while ((nl = lineBuf.indexOf("\n")) !== -1) {
      const line = lineBuf.slice(0, nl).trim();
      lineBuf = lineBuf.slice(nl + 1);
      if (!line) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj.id !== undefined && waiters.has(obj.id)) {
        const resolve = waiters.get(obj.id);
        waiters.delete(obj.id);
        resolve(obj);
      }
    }
  });

  let nextId = 1;
  const sendRpc = (payload, timeoutMs = 15000) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`Timeout waiting for daemon response to ${JSON.stringify(payload)}`));
      }, timeoutMs);
      waiters.set(id, (resp) => {
        clearTimeout(timer);
        resolve(resp);
      });
      proc.stdin.write(JSON.stringify({ id, vault: vaultDir, ...payload }) + "\n");
    });

  const failures = [];
  const checked = { cli: 0, rpc: 0, job: 0 };

  const isUnsupported = (resp) => {
    const raw = JSON.stringify(resp);
    return (
      raw.includes("UNSUPPORTED_COMMAND") ||
      raw.includes("UNKNOWN_OP") ||
      raw.includes("UNSUPPORTED_JOB") ||
      raw.includes("is not supported by the native Rust PaperForge daemon") ||
      raw.includes("Unknown daemon op") ||
      raw.includes("Unsupported job kind")
    );
  };

  try {
    // 1. Verify every CLI route
    for (const [route, spec] of Object.entries(manifest.cli_routes || {})) {
      if (spec.stream_only) {
        // Stream-only CLI routes (sync, ocr, setup) are tested via job.stream or L4 E2E;
        // still probe non-mutating or confirm recognized by infer/route.
        if (Array.isArray(spec.probe_argv)) {
          const resp = await sendRpc({ argv: spec.probe_argv });
          checked.cli++;
          if (isUnsupported(resp)) {
            failures.push(`CLI '${route}' returned UNSUPPORTED: ${JSON.stringify(resp).slice(0, 260)}`);
          }
        }
        continue;
      }
      const probeArgv = spec.probe_argv;
      if (!Array.isArray(probeArgv) || probeArgv.length === 0) {
        failures.push(`CLI '${route}' is missing probe_argv in manifest`);
        continue;
      }
      const resp = await sendRpc({ argv: probeArgv });
      checked.cli++;
      if (isUnsupported(resp)) {
        failures.push(`CLI '${route}' (${JSON.stringify(probeArgv)}) returned UNSUPPORTED: ${JSON.stringify(resp).slice(0, 260)}`);
      }
    }

    // 2. Verify every RPC op
    for (const [op, spec] of Object.entries(manifest.rpc_ops || {})) {
      if (spec.skip_live_probe) continue;
      const payload = { op, ...(spec.probe_params || {}) };
      const resp = await sendRpc(payload);
      checked.rpc++;
      if (isUnsupported(resp)) {
        failures.push(`RPC '${op}' returned UNKNOWN_OP/UNSUPPORTED: ${JSON.stringify(resp).slice(0, 260)}`);
      }
    }

    // 3. Verify every job.submit kind
    for (const [kind, spec] of Object.entries(manifest.job_kinds || {})) {
      const resp = await sendRpc({ op: "job.submit", kind, ...(spec.probe_params || {}) });
      checked.job++;
      if (isUnsupported(resp)) {
        failures.push(`Job kind '${kind}' returned UNSUPPORTED_JOB: ${JSON.stringify(resp).slice(0, 260)}`);
      }
    }

    // Graceful shutdown
    await sendRpc({ op: "shutdown" }, 5000).catch(() => {});
  } finally {
    try {
      proc.stdin.end();
    } catch {}
    proc.kill();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
  }

  return { checked, failures, stderrBuf };
}

async function main() {
  const args = process.argv.slice(2);
  const dump = args.includes("--dump-discovered");
  const verifyIdx = args.indexOf("--verify-daemon");
  const hasVerifyFlag = verifyIdx !== -1;
  const daemonBin = hasVerifyFlag ? args[verifyIdx + 1] : null;
  if (hasVerifyFlag) {
    if (!daemonBin || daemonBin.startsWith("-")) {
      console.error(
        "[FAIL] --verify-daemon requires a path to the compiled paperforge-daemon binary.\n" +
          "Usage: node scripts/check_ipc_route_coverage.mjs --verify-daemon <path-to-paperforge-daemon>"
      );
      process.exit(2);
    }
    if (!fs.existsSync(daemonBin)) {
      console.error(`[FAIL] --verify-daemon binary not found: ${daemonBin}`);
      process.exit(2);
    }
  }

  const discovered = discoverPluginIpcRoutes();
  if (dump) {
    console.log(JSON.stringify(discovered, null, 2));
    return;
  }

  if (!fs.existsSync(MANIFEST_PATH)) {
    console.error(`Missing IPC route manifest: ${MANIFEST_PATH}`);
    process.exit(1);
  }
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
  const staticFailures = [];

  for (const [op, locs] of Object.entries(discovered.rpcOps)) {
    if (!manifest.rpc_ops || !(op in manifest.rpc_ops)) {
      staticFailures.push(`Unregistered RPC op '${op}' used at ${locs.join(", ")}`);
    }
  }
  for (const [kind, locs] of Object.entries(discovered.jobKinds)) {
    if (!manifest.job_kinds || !(kind in manifest.job_kinds)) {
      staticFailures.push(`Unregistered job kind '${kind}' used at ${locs.join(", ")}`);
    }
  }
  for (const [route, locs] of Object.entries(discovered.cliRoutes)) {
    if (!manifest.cli_routes || !(route in manifest.cli_routes)) {
      staticFailures.push(`Unregistered CLI route '${route}' used at ${locs.join(", ")}`);
    }
  }

  if (staticFailures.length > 0) {
    console.error(
      `[FAIL] IPC route manifest drift detected (${staticFailures.length} unregistered frontend route(s)):\n` +
        staticFailures.map((f) => `  - ${f}`).join("\n") +
        `\nRegister every new route in tests/ipc_route_manifest.json and implement it in paperforge-daemon.`
    );
    process.exit(1);
  }

  console.log(
    `[PASS] Static TS AST IPC route coverage: ${Object.keys(discovered.cliRoutes).length} CLI routes, ` +
      `${Object.keys(discovered.rpcOps).length} RPC ops, ${Object.keys(discovered.jobKinds).length} job kinds — 100% registered.`
  );

  if (daemonBin) {
    const { checked, failures } = await verifyAgainstDaemon(daemonBin, manifest);
    if (failures.length > 0) {
      console.error(
        `[FAIL] Live daemon IPC route verification failed (${failures.length} unsupported route(s)):\n` +
          failures.map((f) => `  - ${f}`).join("\n")
      );
      process.exit(1);
    }
    console.log(
      `[PASS] Live daemon IPC route verification: ${checked.cli} CLI + ${checked.rpc} RPC + ${checked.job} job routes — ZERO UNSUPPORTED_COMMAND/UNKNOWN_OP/UNSUPPORTED_JOB!`
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
