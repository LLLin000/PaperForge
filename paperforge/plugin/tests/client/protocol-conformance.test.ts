/**
 * Zero-Python Protocol Conformance Tests (ADR-024).
 *
 * Replaces legacy Python-process (`python -m paperforge`) conformance tests
 * that depended on `import paperforge` and `tests/sandbox/exports/骨科.json`.
 *
 * Verifies:
 * 1. Client/transport wire contracts unconditionally via MockTransport +
 *    NdjsonStreamParser (PFResult envelopes, #137 frozen 10-event NDJSON
 *    vocabulary, single-terminal fail-closed rules, native `ocr --dry-run`
 *    index preflight, native `ocr --stream` dispatch, and `NO_NATIVE_DAEMON`
 *    expected setup handling).
 * 2. Real compiled Rust `paperforge-daemon` binary conformance when present
 *    on disk (JSON cleanliness, schema-v2 probes, and read-only vault hash
 *    invariance).
 */
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  NdjsonStreamParser,
  NodeProcessTransport,
} from "../../src/client/node-transport";
import { PaperForgeClient } from "../../src/client/paperforge-client";
import {
  AsyncEventQueue,
  type NdjsonEvent,
  type Transport,
} from "../../src/client/transport";

const PLUGIN_DIR = process.cwd();
const REPO_ROOT = path.resolve(PLUGIN_DIR, "..", "..");
const SIMPLE_VAULT = path.resolve(PLUGIN_DIR, "test", "vaults", "simple");
const LOCAL_RUST_BIN = path.join(
  REPO_ROOT,
  "crates",
  "paperforge-daemon",
  "target",
  "release",
  process.platform === "win32" ? "paperforge-daemon.exe" : "paperforge-daemon"
);

/** #137 froze this vocabulary; a new event name is a contract change. */
const FROZEN_EVENTS = new Set([
  "start",
  "preflight",
  "phase",
  "progress",
  "paper_settled",
  "heartbeat",
  "item_result",
  "result",
  "error",
  "cancelled",
]);

function hashTree(root: string): string {
  const hash = createHash("sha256");
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        hash.update(path.relative(root, full).split(path.sep).join("/"));
        hash.update(readFileSync(full));
      }
    }
  };
  walk(root);
  return hash.digest("hex");
}

describe("Zero-Python protocol conformance (client & stream contracts)", () => {
  it("enforces the frozen #137 10-event NDJSON vocabulary and single-terminal rule", () => {
    const parser = new NdjsonStreamParser();
    const lines = [
      { schema_version: 1, event: "start", operation: "ocr" },
      { schema_version: 1, event: "progress", operation: "ocr", current: 1, total: 1, item_id: "K1" },
      { schema_version: 1, event: "item_result", operation: "ocr", item_id: "K1", status: "done" },
      { schema_version: 1, event: "result", operation: "ocr", result: { ok: true, data: { succeeded: ["K1"] } } },
    ];
    const events = parser.feed(lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    parser.finishEOF();
    expect(parser.protocolFailure).toBeUndefined();
    expect(parser.terminalSeen).toBe(true);
    expect(events).toHaveLength(4);
    for (const ev of events) {
      expect(FROZEN_EVENTS.has(ev.event)).toBe(true);
    }

    // Event after terminal fails closed
    const bad = new NdjsonStreamParser();
    bad.feed(
      JSON.stringify({ schema_version: 1, event: "result", operation: "ocr", result: { ok: true } }) +
        "\n" +
        JSON.stringify({ schema_version: 1, event: "progress", operation: "ocr" }) +
        "\n"
    );
    expect(bad.protocolFailure).toBe("event after terminal");
  });

  it("planIndexRun invokes native Rust `ocr --dry-run --json` with scoped keys and parses IndexPlanDto", async () => {
    let seenArgv: string[] = [];
    const transport: Transport = {
      execute: async (argv) => {
        seenArgv = argv;
        return JSON.stringify({
          ok: true,
          command: "ocr",
          version: "2.1.10",
          data: {
            total_selected: 2,
            needs_ocr_keys: ["K1"],
            skip_ocr_keys: ["K2"],
            needs_ocr_pages: 12,
            ocr_configured: true,
            target_label: "已索引",
            upload_disclosure: "Local/configured provider",
            plan_token: "tok_native_123",
          },
        });
      },
      stream: () => {
        throw new Error("unexpected stream");
      },
    };
    const client = new PaperForgeClient({ transport });
    const plan = await client.planIndexRun(["K1", "K2"]);
    expect(seenArgv).toEqual([
      "ocr",
      "--dry-run",
      "--json",
      "--key",
      "K1",
      "--key",
      "K2",
    ]);
    expect(plan.total_selected).toBe(2);
    expect(plan.needs_ocr_keys).toEqual(["K1"]);
    expect(plan.skip_ocr_keys).toEqual(["K2"]);
    expect(plan.plan_token).toBe("tok_native_123");
  });

  it("runOcrIndex streams native Rust `ocr --stream --key ... --plan-token ...` and returns ActionRunResult", async () => {
    let seenArgv: string[] = [];
    const streamedEvents: NdjsonEvent[] = [
      { schema_version: 1, event: "start", operation: "ocr", total: 1 },
      { schema_version: 1, event: "progress", operation: "ocr", current: 1, total: 1, item_id: "K1" },
      {
        schema_version: 1,
        event: "result",
        operation: "ocr",
        result: { ok: true, command: "ocr", data: { succeeded: ["K1"], failed: [], total: 1 } },
      },
    ];
    const transport: Transport = {
      execute: async () => {
        throw new Error("unexpected execute");
      },
      stream: (argv, options) => {
        seenArgv = argv;
        const queue = new AsyncEventQueue<NdjsonEvent>();
        for (const ev of streamedEvents) {
          queue.push(ev);
          options?.onEvent?.(ev);
        }
        queue.finish();
        return {
          events: queue,
          stop: () => {},
          outcome: Promise.resolve({
            ok: true,
            exitCode: 0,
            cancelled: false,
            events: streamedEvents,
          }),
        };
      },
    };
    const client = new PaperForgeClient({ transport });
    const seen: string[] = [];
    const res = await client.runOcrIndex(
      { kind: "papers", keys: ["K1"] },
      {
        planToken: "tok_native_123",
        onEvent: (ev) => seen.push(ev.event),
      }
    );
    expect(seenArgv).toEqual([
      "ocr",
      "--stream",
      "--key",
      "K1",
      "--plan-token",
      "tok_native_123",
    ]);
    expect(res.ok).toBe(true);
    expect(seen).toEqual(["start", "progress", "result"]);
    expect((res.payload?.data as { succeeded?: string[] })?.succeeded).toEqual(["K1"]);
  });

  it("preserves NO_NATIVE_DAEMON as an expected setup state through runAction", async () => {
    const transport: Transport = {
      execute: async (argv) => {
        if (argv[0] === "action" && argv[1] === "describe") {
          return JSON.stringify({
            ok: true,
            command: "action",
            version: "2.1.10",
            data: {
              action_id: "ocr.run",
              execution_mode: "result",
              availability: "available",
            },
          });
        }
        const err = new Error("native engine not installed") as Error & {
          code: string;
        };
        err.code = "NO_NATIVE_DAEMON";
        throw err;
      },
      stream: () => {
        throw new Error("unexpected stream");
      },
    };
    const client = new PaperForgeClient({ transport });
    const res = await client.runAction({
      action_id: "ocr.run",
      scope: { kind: "all" },
      confirm: "ocr.run",
    });
    expect(res.ok).toBe(false);
    expect((res.payload?.error as { code?: string })?.code).toBe(
      "NO_NATIVE_DAEMON"
    );
  });
});

describe.runIf(existsSync(LOCAL_RUST_BIN))(
  "Protocol conformance (real native Rust paperforge-daemon)",
  { timeout: 30_000 },
  () => {
    let vault = "";
    let transport: NodeProcessTransport;

    beforeAll(() => {
      vault = mkdtempSync(path.join(tmpdir(), "pf-protocol-rust-"));
      cpSync(SIMPLE_VAULT, vault, { recursive: true });
      transport = new NodeProcessTransport({
        vaultPath: vault,
        nativeDaemonPath: LOCAL_RUST_BIN,
      });
    });

    afterAll(async () => {
      await transport?.shutdownDaemonAsync();
      if (vault) rmSync(vault, { recursive: true, force: true });
    });

    it("emits exactly one JSON object on stdout for config paths and installation probe", async () => {
      const resultText = (
        await transport.execute(["config", "paths", "--json"])
      ).trim();
      expect(resultText.startsWith("{")).toBe(true);
      expect(resultText.endsWith("}")).toBe(true);
      const envelope = JSON.parse(resultText) as Record<string, unknown>;
      expect(Object.keys(envelope)).toEqual(
        expect.arrayContaining(["ok", "command", "version", "data"])
      );
      expect(envelope.ok).toBe(true);

      const probe = JSON.parse(
        (await transport.execute(["probe", "installation", "--json"])).trim()
      ) as Record<string, unknown>;
      expect(probe.schema_version).toBe(2);
      expect(probe.module).toBe("installation");
      for (const field of [
        "capability_state",
        "activity_state",
        "user_state",
        "severity",
      ]) {
        expect(typeof probe[field]).toBe("string");
      }
    });

    it("leaves the vault byte-identical for read-only action list surface", async () => {
      const before = hashTree(vault);
      const client = new PaperForgeClient({ transport });
      const actions = await client.listActions();
      expect(Array.isArray(actions)).toBe(true);
      expect(hashTree(vault)).toBe(before);
    });
  }
);
