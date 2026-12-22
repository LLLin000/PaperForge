import * as fs from "fs";
import * as path from "path";
import { describe, expect, it } from "vitest";

const PLUGIN_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(PLUGIN_ROOT, "..", "..");

function readUtf8(relFromRepo: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relFromRepo), "utf8");
}

function extractClientNativeOps(tsSource: string): string[] {
  const ops = new Set<string>();
  const patterns = [
    /\bop\s*:\s*["'](native\.[a-z0-9_.]+)["']/g,
    /\b(?:_rpcData|_transRpc)\s*\(\s*["'](native\.[a-z0-9_.]+)["']/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(tsSource)) !== null) {
      ops.add(m[1]);
    }
  }
  return [...ops].sort();
}

function extractKernelRouteCommands(routerSource: string): Set<string> {
  const blockMatch = routerSource.match(
    /pub const KERNEL_ROUTES:\s*&\[KernelRoute\]\s*=\s*&\[([\s\S]*?)\];/
  );
  if (!blockMatch) {
    throw new Error("KERNEL_ROUTES table not found in kernel_router.rs");
  }
  const cmds = new Set<string>();
  const re = /command:\s*"([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(blockMatch[1])) !== null) {
    cmds.add(m[1]);
  }
  return cmds;
}

function extractMainDispatchOps(mainSource: string): Set<string> {
  const ops = new Set<string>();
  const re = /"(native\.[a-z0-9_.]+)"\s*=>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(mainSource)) !== null) {
    ops.add(m[1]);
  }
  return ops;
}

describe("TS <-> Rust RPC contract parity", () => {
  it("registers every native.* op called by paperforge-client.ts in both KERNEL_ROUTES and main.rs dispatch", () => {
    const clientSrc = readUtf8(
      "paperforge/plugin/src/client/paperforge-client.ts"
    );
    const routerSrc = readUtf8("crates/paperforge-daemon/src/kernel_router.rs");
    const mainSrc = readUtf8("crates/paperforge-daemon/src/main.rs");

    const clientOps = extractClientNativeOps(clientSrc);
    expect(clientOps.length).toBeGreaterThanOrEqual(15);

    const kernelRoutes = extractKernelRouteCommands(routerSrc);
    const mainDispatch = extractMainDispatchOps(mainSrc);

    const missingInKernelRoutes = clientOps.filter(
      (op) => !kernelRoutes.has(op)
    );
    const missingInMainDispatch = clientOps.filter(
      (op) => !mainDispatch.has(op)
    );

    expect(
      missingInKernelRoutes,
      `Missing from KERNEL_ROUTES: ${missingInKernelRoutes.join(", ")}`
    ).toEqual([]);
    expect(
      missingInMainDispatch,
      `Missing from main.rs dispatch: ${missingInMainDispatch.join(", ")}`
    ).toEqual([]);
  });

  it("exposes coalesced bool from native.trans.start in tool_bridges.rs", () => {
    const bridgesSrc = readUtf8("crates/paperforge-daemon/src/tool_bridges.rs");
    const match = bridgesSrc.match(
      /pf_ok\(\s*"native\.trans\.start",\s*json!\(\{([\s\S]*?)\}\)/
    );
    expect(match).not.toBeNull();
    expect(match![1]).toContain('"coalesced": coalesced');
  });

  it("keeps .pf-orb-root z-index strictly below Obsidian modal layer (50)", () => {
    const css = readUtf8("paperforge/plugin/styles.css");
    const orbRule = css.match(/\.pf-orb-root\s*\{([^}]*)\}/);
    expect(orbRule).not.toBeNull();
    const zMatch = orbRule![1].match(/z-index\s*:\s*(\d+)/);
    expect(zMatch).not.toBeNull();
    const zIndex = Number(zMatch![1]);
    expect(zIndex).toBeGreaterThan(0);
    expect(zIndex).toBeLessThan(50);
  });
});
