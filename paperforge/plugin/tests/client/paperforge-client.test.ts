/**
 * PaperForgeClient test suite.
 *
 * Tests the core client against MockTransport covering:
 * - In-memory caching with TTL
 * - In-flight read deduplication
 * - No deduplication on mutations
 * - Generation / epoch invalidation (Anti-Resurrection race guard)
 * - OperationLock execution ownership and deterministic release
 */

import { describe, it, expect, beforeEach } from "vitest";
import { MockTransport } from "./mock-transport";
import { PaperForgeClient } from "../../src/client/paperforge-client";
import type { NdjsonEvent } from "../../src/client/transport";

function mockEnvelope(mod: string, state = "ready"): string {
  return JSON.stringify({
    schema_version: 2,
    module: mod,
    capability_state: state,
    activity_state: "idle",
    user_state: state,
    capability_kind: "operational",
    maintenance_eligible: false,
    user_visible_failure: false,
    user_impact: null,
    activity_label: null,
    activity_progress: null,
    severity: "ok",
    reason: { code: `${mod}.ready`, message: "Ready" },
    action_primary: null,
    details: {},
    ttl_seconds: 60,
    updated_at: new Date().toISOString(),
  });
}

describe("PaperForgeClient", () => {
  let transport: MockTransport;
  let client: PaperForgeClient;
  let simulatedTime: number;

  beforeEach(() => {
    transport = new MockTransport();
    simulatedTime = 1000000;
    client = new PaperForgeClient({
      transport,
      clock: () => simulatedTime,
    });
  });

  describe("Observation & TTL Caching", () => {
    it("fetches and caches probe results within TTL", async () => {
      transport.executeHandler = (argv) => {
        if (argv.includes("ocr")) return mockEnvelope("ocr", "ready");
        return "{}";
      };

      const env1 = await client.probe("ocr");
      expect(env1.module).toBe("ocr");
      expect(transport.calls.length).toBe(1);

      // Subsequent call within TTL (60s = 60000ms)
      simulatedTime += 30000;
      const env2 = await client.probe("ocr");
      expect(env2.module).toBe("ocr");
      expect(transport.calls.length).toBe(1); // Served from cache!

      // After TTL expires
      simulatedTime += 35000; // Total 65s > 60s
      const env3 = await client.probe("ocr");
      expect(env3.module).toBe("ocr");
      expect(transport.calls.length).toBe(2); // Fresh call made!
    });
    it("passes OCR keys as separate CLI arguments", async () => {
      transport.executeHandler = (argv) => {
        expect(argv).toEqual(["ocr", "list", "--json", "--keys", "A", "B"]);
        return "[]";
      };

      await client.queryOcrPapers(["B", "A"]);
    });
  });

  describe("In-Flight Read Deduplication", () => {
    it("deduplicates concurrent reads into a single transport call", async () => {
      let callCount = 0;
      let resolvePromise: (val: string) => void;
      const deferred = new Promise<string>((res) => {
        resolvePromise = res;
      });

      transport.executeHandler = () => {
        callCount++;
        return deferred;
      };

      // Launch two concurrent probe reads
      const promise1 = client.probe("library");
      const promise2 = client.probe("library");

      expect(callCount).toBe(1); // Only 1 transport call dispatched!

      // Resolve the transport call
      resolvePromise!(mockEnvelope("library", "ready"));

      const [res1, res2] = await Promise.all([promise1, promise2]);
      expect(res1.module).toBe("library");
      expect(res2.module).toBe("library");
      expect(callCount).toBe(1);
    });

    it("never deduplicates mutation requests", async () => {
      let runCount = 0;
      transport.executeHandler = (argv) => {
        if (argv.includes("action") && argv.includes("run")) {
          runCount++;
          return JSON.stringify({ ok: true, data: { executed: runCount } });
        }
        return "{}";
      };

      const p1 = client.runAction({
        action_id: "test.mutation",
        scope: { kind: "all" },
      });
      const p2 = client.runAction({
        action_id: "test.mutation",
        scope: { kind: "all" },
      });

      await Promise.all([p1, p2]);
      expect(runCount).toBe(2); // Both mutations executed separately!
    });
  });

  describe("Machine Contract & Dynamic Execution Mode Routing", () => {
    it("routes execution_mode=result to execute and never calls stream", async () => {
      let executeCalls = 0;
      let streamCalls = 0;

      transport.executeHandler = (argv) => {
        if (argv.includes("describe")) {
          return JSON.stringify({
            ok: true,
            command: "action.describe",
            version: "1.5.15",
            data: {
              action_id: "any.result_action",
              execution_mode: "result",
            },
          });
        }
        if (argv.includes("run")) {
          executeCalls++;
          return JSON.stringify({ ok: true, data: { done: true } });
        }
        return "{}";
      };

      transport.streamHandler = () => {
        streamCalls++;
        return { events: [], outcome: { ok: true } };
      };

      const result = await client.runAction({
        action_id: "any.result_action",
        scope: { kind: "all" },
      });

      expect(result.ok).toBe(true);
      expect(executeCalls).toBe(1);
      expect(streamCalls).toBe(0); // Stream must never be called!
    });

    it.each([
      {
        raw: JSON.stringify({
          ok: false,
          error: {
            code: "action.scope_invalid",
            message: "Unknown paper",
            details: { keys: ["MISSING"] },
          },
        }),
        exitCode: 2,
        expectedCode: "action.scope_invalid",
      },
      {
        raw: JSON.stringify({
          ok: false,
          error: {
            code: "action.confirmation_required",
            message: "Confirm affected papers",
          },
        }),
        exitCode: 0,
        expectedCode: "action.confirmation_required",
      },
      {
        raw: JSON.stringify({ ok: true, data: {} }),
        exitCode: 2,
        expectedCode: "protocol_contradiction",
      },
      { raw: "not JSON", exitCode: 0, expectedCode: "protocol_error" },
      {
        raw: JSON.stringify({ data: {} }),
        exitCode: 0,
        expectedCode: "protocol_error",
      },
    ])(
      "keeps action rejection authoritative ($expectedCode, rc=$exitCode)",
      async ({ raw, exitCode, expectedCode }) => {
        transport.executeHandler = (argv) => {
          if (argv.includes("describe")) {
            return JSON.stringify({
              ok: true,
              data: { execution_mode: "result" },
            });
          }
          if (exitCode !== 0) {
            throw Object.assign(new Error("Process failed"), {
              exitCode,
              stdout: raw,
            });
          }
          return raw;
        };
        const result = await client.runAction({
          action_id: "memory.build",
          scope: { kind: "papers", keys: ["MISSING"] },
        });
        expect(result.ok).toBe(false);
        expect(result.exitCode).toBe(exitCode);
        expect(result.payload?.error).toMatchObject({ code: expectedCode });
        if (expectedCode === "action.scope_invalid") {
          expect(result.payload?.error).toEqual({
            code: "action.scope_invalid",
            message: "Unknown paper",
            details: { keys: ["MISSING"] },
          });
        }
      }
    );

    it.each(["unavailable", "busy"])(
      "keeps %s preflight failures machine-readable without dispatch",
      async (availability) => {
        transport.executeHandler = (argv) => {
          if (!argv.includes("describe")) throw new Error("Must not dispatch");
          return JSON.stringify({
            ok: true,
            data: {
              execution_mode: "result",
              availability,
              availability_reason: "Resolve preflight first",
            },
          });
        };
        const result = await client.runAction({ action_id: "memory.build" });
        expect(result.ok).toBe(false);
        expect(result.payload?.error).toMatchObject({
          code: availability === "busy" ? "action.busy" : "action.unavailable",
          message: "Resolve preflight first",
        });
      }
    );

    it("routes execution_mode=stream to stream and never executes action run directly", async () => {
      let actionRunExecuteCalls = 0;
      let streamCalls = 0;

      transport.executeHandler = (argv) => {
        if (argv.includes("describe")) {
          return JSON.stringify({
            ok: true,
            command: "action.describe",
            version: "1.5.15",
            data: {
              action_id: "any.stream_action",
              execution_mode: "stream",
            },
          });
        }
        if (argv.includes("run")) {
          actionRunExecuteCalls++;
          return JSON.stringify({ ok: true });
        }
        return "{}";
      };

      transport.streamHandler = (argv) => {
        streamCalls++;
        expect(argv).toEqual([
          "action",
          "run",
          "any.stream_action",
          "--scope",
          "all",
          "--json",
        ]);
        return {
          events: [
            {
              schema_version: 1,
              event: "start",
              operation: "action.any.stream_action",
            },
            {
              schema_version: 1,
              event: "result",
              operation: "action.any.stream_action",
              result: { ok: true, count: 42 },
            },
          ],
          outcome: { ok: true, exitCode: 0 },
        };
      };

      const result = await client.runAction({
        action_id: "any.stream_action",
        scope: { kind: "all" },
      });

      expect(result.ok).toBe(true);
      expect(result.payload).toEqual({ ok: true, count: 42 });
      expect(streamCalls).toBe(1);
      expect(actionRunExecuteCalls).toBe(0); // execute must never be called for running the action!
    });

    it("unwraps real PFResult envelope in describeAction", async () => {
      transport.executeHandler = (argv) => {
        if (argv.includes("describe") && argv.includes("ocr.run")) {
          return JSON.stringify({
            ok: true,
            command: "action.describe",
            version: "1.5.15",
            data: {
              schema_version: 1,
              action_id: "ocr.run",
              execution_mode: "stream",
              availability: "available",
            },
          });
        }
        return "{}";
      };

      const desc = await client.describeAction("ocr.run");
      expect(desc.action_id).toBe("ocr.run");
      expect(desc.execution_mode).toBe("stream");
    });

    it("unwraps real PFResult envelope in listActions", async () => {
      transport.executeHandler = (argv) => {
        if (argv.includes("list")) {
          return JSON.stringify({
            ok: true,
            command: "action.list",
            version: "1.5.15",
            data: {
              actions: [
                { action_id: "ocr.run", execution_mode: "stream" },
                { action_id: "memory.build", execution_mode: "result" },
              ],
            },
          });
        }
        return "{}";
      };

      const actions = await client.listActions();
      expect(Array.isArray(actions)).toBe(true);
      expect(actions.length).toBe(2);
      expect(actions[0].action_id).toBe("ocr.run");
      expect(actions[0].execution_mode).toBe("stream");
    });

    it("preserves confirm flag when running a streaming action", async () => {
      transport.executeHandler = (argv) => {
        if (argv.includes("describe")) {
          return JSON.stringify({
            ok: true,
            command: "action.describe",
            version: "1.5.15",
            data: {
              action_id: "embed.build",
              execution_mode: "stream",
            },
          });
        }
        return "{}";
      };

      let capturedArgv: string[] = [];
      transport.streamHandler = (argv) => {
        capturedArgv = argv;
        return {
          events: [
            {
              schema_version: 1,
              event: "start",
              operation: "action.embed.build",
            },
            {
              schema_version: 1,
              event: "result",
              operation: "action.embed.build",
              result: { ok: true },
            },
          ],
          outcome: { ok: true, exitCode: 0 },
        };
      };

      const res = await client.runAction({
        action_id: "embed.build",
        scope: { kind: "all" },
        confirm: "embed.build",
      });

      expect(res.ok).toBe(true);
      expect(capturedArgv).toContain("--confirm");
      expect(capturedArgv[capturedArgv.indexOf("--confirm") + 1]).toBe(
        "embed.build"
      );
    });

    it("preserves follow auto flag when running streaming action", async () => {
      transport.executeHandler = (argv) => {
        if (argv.includes("describe")) {
          return JSON.stringify({
            ok: true,
            command: "action.describe",
            version: "1.5.15",
            data: {
              action_id: "ocr.run",
              execution_mode: "stream",
            },
          });
        }
        return "{}";
      };

      let capturedArgv: string[] = [];
      transport.streamHandler = (argv) => {
        capturedArgv = argv;
        return {
          events: [
            { schema_version: 1, event: "start", operation: "action.ocr.run" },
            {
              schema_version: 1,
              event: "result",
              operation: "action.ocr.run",
              result: { ok: true },
            },
          ],
          outcome: { ok: true, exitCode: 0 },
        };
      };

      const res = await client.runAction({
        action_id: "ocr.run",
        scope: { kind: "papers", keys: ["PAPER1"] },
        follow: "auto",
      });

      expect(res.ok).toBe(true);
      expect(capturedArgv).toContain("--follow");
      expect(capturedArgv[capturedArgv.indexOf("--follow") + 1]).toBe("auto");
      expect(capturedArgv).toContain("--key");
      expect(capturedArgv[capturedArgv.indexOf("--key") + 1]).toBe("PAPER1");
    });
  });

  describe("Generation / Epoch Invalidation & Anti-Resurrection Guard", () => {
    it("discards late-arriving reads across a mutation boundary so they never resurrect stale cache", async () => {
      let resolveSlowRead: (val: string) => void;
      const slowReadPromise = new Promise<string>((res) => {
        resolveSlowRead = res;
      });

      let readCallCount = 0;
      transport.executeHandler = (argv) => {
        if (argv.includes("probe") && argv.includes("ocr")) {
          readCallCount++;
          if (readCallCount === 1) {
            // First read is slow
            return slowReadPromise;
          }
          // Subsequent reads return fresh ready status
          return mockEnvelope("ocr", "ready");
        }
        if (argv.includes("action") && argv.includes("run")) {
          return JSON.stringify({ ok: true, data: {} });
        }
        return "{}";
      };

      // 1. Start Read A at generation 0
      const initialEpoch = client.getEpoch();
      const slowRead = client.probe("ocr");
      expect(readCallCount).toBe(1);

      // 2. Mutation B runs and commits, bumping generation to 1
      await client.runAction({
        action_id: "ocr.rebuild",
        scope: { kind: "all" },
      });
      expect(client.getEpoch()).toBe(initialEpoch + 1);

      // 3. Old Read A from generation 0 finally resolves with stale status
      resolveSlowRead!(mockEnvelope("ocr", "degraded"));
      const slowResult = await slowRead;
      expect(slowResult.capability_state).toBe("degraded");

      // 4. Critical check: assert stale Read A did NOT populate the generation 1 cache!
      const freshRead = await client.probe("ocr");
      expect(freshRead.capability_state).toBe("ready");
      expect(readCallCount).toBe(2); // Had to fetch fresh because stale result was NOT cached!
    });
  });

  describe("OperationLock & Execution Ownership", () => {
    it("serializes same-lane streaming operations while permitting concurrent independent lanes", async () => {
      transport.streamHandler = () => ({
        delayMs: 50,
        events: [
          { schema_version: 1, event: "start", operation: "ocr" },
          { schema_version: 1, event: "result", operation: "ocr" },
        ],
        outcome: { ok: true, exitCode: 0 },
      });

      expect(client.isOperationActive()).toBe(false);

      const handle = client.streamOperation("ocr.task", ["ocr", "run"]);
      expect(client.isOperationActive()).toBe(true);
      expect(client.isOperationActive("ocr")).toBe(true);
      expect(client.isOperationActive("embed")).toBe(false);
      expect(client.activeOperationId).toBe("ocr.task");

      // Second streaming operation in the SAME lane must be rejected
      expect(() => {
        client.streamOperation("ocr.redo", ["ocr", "redo"]);
      }).toThrow(/Another operation is already active/);

      // Distinct lane ("embed") proceeds concurrently!
      const embedHandle = client.streamOperation("embed.task", [
        "embed",
        "build",
      ]);
      expect(client.isOperationActive("embed")).toBe(true);

      const [outcome, embedOutcome] = await Promise.all([
        handle.outcome,
        embedHandle.outcome,
      ]);
      expect(outcome.ok).toBe(true);
      expect(embedOutcome.ok).toBe(true);
      expect(client.isOperationActive()).toBe(false);
      expect(client.activeOperationId).toBeNull();
    });

    it("returns action.busy without replacing the current operation", async () => {
      transport.executeHandler = () =>
        JSON.stringify({
          ok: true,
          data: {
            action_id: "ocr.run",
            execution_mode: "stream",
            availability: "available",
          },
        });
      transport.streamHandler = () => ({
        delayMs: 50,
        events: [],
        outcome: { ok: true, exitCode: 0 },
      });
      const active = client.streamOperation("first.operation", ["ocr", "run"]);
      try {
        const result = await client.runAction({
          action_id: "ocr.run",
          scope: { kind: "papers", keys: ["A"] },
        });
        expect(result.ok).toBe(false);
        expect(result.payload).toMatchObject({
          error: { code: "action.busy" },
        });
        expect(client.activeOperationId).toBe("first.operation");
        expect(
          transport.calls.filter((call) => call.kind === "stream")
        ).toHaveLength(1);
      } finally {
        await active.outcome;
      }
      expect(client.isOperationActive()).toBe(false);
    });

    it("keeps a truncated action stream diagnosable without exposing raw output", async () => {
      transport.executeHandler = () =>
        JSON.stringify({
          ok: true,
          data: {
            action_id: "ocr.run",
            execution_mode: "stream",
            availability: "available",
          },
        });
      transport.streamHandler = () => ({
        events: [{ schema_version: 1, event: "start", operation: "ocr.run" }],
        outcome: { ok: false, exitCode: 1 },
        failProtocol: "PRIVATE_OUTPUT: EOF without terminal event",
      });
      const result = await client.runAction({
        action_id: "ocr.run",
        scope: { kind: "papers", keys: ["A"] },
      });
      expect(result.ok).toBe(false);
      expect(result.payload).toMatchObject({
        ok: false,
        error: { code: "protocol_failure" },
      });
      expect(JSON.stringify(result)).not.toContain("PRIVATE_OUTPUT");
      expect(client.isOperationActive()).toBe(false);
    });

    it("releases OperationLock on error, failure, or cancellation", async () => {
      // 1. Error release
      transport.streamHandler = () => ({
        events: [{ schema_version: 1, event: "error", operation: "test" }],
        outcome: { ok: false, exitCode: 1 },
      });

      const h1 = client.streamOperation("failing.task", ["test"]);
      await h1.outcome;
      expect(client.isOperationActive()).toBe(false);

      // 2. Cancellation release
      transport.streamHandler = () => ({
        delayMs: 200,
        events: [{ schema_version: 1, event: "start", operation: "test" }],
      });

      const h2 = client.streamOperation("cancellable.task", ["test"]);
      expect(client.isOperationActive()).toBe(true);
      client.cancelActiveOperation();
      const outcome = await h2.outcome;
      expect(outcome.cancelled).toBe(true);
      expect(client.isOperationActive()).toBe(false);
    });
    describe("Search & Retrieve Query Interface", () => {
      it("supports search with options and backward-compatible numeric limit", async () => {
        transport.executeHandler = (argv) => {
          return JSON.stringify({
            ok: true,
            data: { matches: [{ id: "1" }], argv },
          });
        };

        const res1 = await client.search("cancer", { limit: 10 });
        expect(transport.calls[transport.calls.length - 1].argv).toEqual([
          "search",
          "cancer",
          "--limit",
          "10",
          "--json",
        ]);
        expect(res1).toEqual([{ id: "1" }]);

        await client.search("cancer", 15);
        expect(transport.calls[transport.calls.length - 1].argv).toEqual([
          "search",
          "cancer",
          "--limit",
          "15",
          "--json",
        ]);
      });

      it("supports retrieve with options (deep, paper) and backward-compatible numeric limit", async () => {
        transport.executeHandler = (argv) => {
          return JSON.stringify({
            ok: true,
            data: { matches: [{ id: "2" }], argv },
          });
        };

        const res1 = await client.retrieve("quantum", {
          limit: 8,
          deep: true,
          paper: "P123",
        });
        expect(transport.calls[transport.calls.length - 1].argv).toEqual([
          "retrieve",
          "quantum",
          "--limit",
          "8",
          "--deep",
          "--paper",
          "P123",
          "--json",
        ]);
        expect(res1).toEqual([{ id: "2" }]);

        await client.retrieve("quantum", 3);
        expect(transport.calls[transport.calls.length - 1].argv).toEqual([
          "retrieve",
          "quantum",
          "--limit",
          "3",
          "--json",
        ]);
      });

      it("exposes served runtime capability metadata and treats missing runtime block as unsupported", async () => {
        transport.executeHandler = (argv) => {
          if (argv[1] === "modern") {
            return JSON.stringify({
              ok: true,
              data: {
                matches: [],
                runtime: {
                  package_version: "2.0.37",
                  capabilities: { crosslingual_retrieval: true },
                },
                route_explanation: { degraded: false },
              },
            });
          }
          if (argv[1] === "degraded") {
            return JSON.stringify({
              ok: true,
              data: {
                matches: [],
                runtime: {
                  package_version: "2.0.37",
                  capabilities: { crosslingual_retrieval: true },
                },
                route_explanation: {
                  degraded: true,
                  degraded_reason: "gte_artifacts_missing",
                },
              },
            });
          }
          return JSON.stringify({ ok: true, data: { matches: [] } });
        };

        await client.retrieve("modern", { deep: true });
        expect(client.getLastRetrievalMeta()).toEqual({
          runtimeVersion: "2.0.37",
          crosslingualRetrieval: true,
          crosslingualEffective: true,
          degraded: false,
          degradedReason: undefined,
          coverage: undefined,
        });
        // A cached repeat keeps the served capability metadata, not null.
        await client.retrieve("modern", { deep: true });
        expect(client.getLastRetrievalMeta()?.crosslingualRetrieval).toBe(true);

        await client.retrieve("degraded", { deep: true });
        expect(client.getLastRetrievalMeta()).toMatchObject({
          degraded: true,
          degradedReason: "gte_artifacts_missing",
        });

        // Old runtime response has no `runtime` block: explicitly unsupported.
        await client.retrieve("legacy", { deep: true });
        expect(client.getLastRetrievalMeta()).toEqual({
          runtimeVersion: undefined,
          crosslingualRetrieval: false,
          crosslingualEffective: false,
          degraded: false,
          degradedReason: undefined,
          coverage: undefined,
        });
      });

      it("PRESERVES code+vector_state on search/retrieve rejections (zero AND nonzero exits)", async () => {
        const mkRejection = (code: string, data: unknown, exitCode: number) => {
          const e: Error & { exitCode?: number; stdout?: string } = new Error(
            `PaperForge command failed (exit code ${exitCode})`
          );
          e.exitCode = exitCode;
          e.stdout = JSON.stringify({
            ok: false,
            command: exitCode === 0 ? "search" : "retrieve",
            version: "1",
            data,
            error: { code, message: `${code} happened` },
          });
          return e;
        };
        // nonzero rc + structured ok:false: authority reason survives.
        transport.executeHandler = () => {
          throw mkRejection("PATH_NOT_FOUND", null, 1);
        };
        const missing: { code?: unknown; data?: unknown } = await client
          .search("q")
          .catch((e) => e);
        expect(missing.code).toBe("PATH_NOT_FOUND");
        // missing DB is not missing vectors: data stays null, never vector_state.
        expect(missing.data).toBeNull();

        transport.executeHandler = () => {
          throw mkRejection(
            "PRECONDITION_FAILED",
            { vector_state: "not_built" },
            1
          );
        };
        const stale: { code?: unknown; data?: unknown } = await client
          .retrieve("q", { deep: true })
          .catch((e) => e);
        expect(stale.code).toBe("PRECONDITION_FAILED");
        expect(stale.data).toEqual({ vector_state: "not_built" });

        // resolved ok:false (rc=0): same contract, no transport error.
        transport.executeHandler = () =>
          JSON.stringify({
            ok: false,
            data: { vector_state: "stale" },
            error: { code: "PRECONDITION_FAILED", message: "stale" },
          });
        const rc0: { code?: unknown; data?: unknown } = await client
          .retrieve("q")
          .catch((e) => e);
        expect(rc0.code).toBe("PRECONDITION_FAILED");
        expect(rc0.data).toEqual({ vector_state: "stale" });
      });

      it("search cache/signature unchanged: same key, TTL, unwrap shape", async () => {
        let calls = 0;
        transport.executeHandler = () => {
          calls += 1;
          return JSON.stringify({
            ok: true,
            data: { matches: [{ id: calls }] },
          });
        };
        const a = await client.search("same", { limit: 7 });
        const b = await client.search("same", { limit: 7 });
        expect(a).toEqual(b);
        expect(calls).toBe(1);
      });

      it("invalidates search and memory caches across generation epoch on build actions", async () => {
        let searchCallCount = 0;
        transport.executeHandler = (argv) => {
          if (argv[0] === "search") {
            searchCallCount++;
            return JSON.stringify({ ok: true, data: { matches: [] } });
          }
          if (argv[0] === "action" && argv[1] === "describe") {
            return JSON.stringify({
              ok: true,
              data: {
                action_id: argv[2],
                availability: "available",
                execution_mode: "result",
                confirmation: "none",
              },
            });
          }
          if (argv[0] === "action" && argv[1] === "run") {
            return JSON.stringify({ ok: true, data: { status: "ok" } });
          }
          return "{}";
        };

        await client.search("test");
        expect(searchCallCount).toBe(1);

        // Same search within TTL is cached
        await client.search("test");
        expect(searchCallCount).toBe(1);

        // Run action invalidates cache
        await client.runAction({ action_id: "memory.rebuild" });

        // Next search fetches fresh from transport
        await client.search("test");
        expect(searchCallCount).toBe(2);
      });
    });
  });

  /**
   * Configuration & Read-Model Contract (Ticket 07 Stage 2 step 2).
   *
   * Regression guard carried over from the deleted config-client.ts
   * (read-model-client.test.ts): the typed methods must emit exactly
   * `paperforge <subcommand> ... --json`; the client owns the only argv
   * assembly and the only PFResult unwrap. A structured ok:false PFResult is
   * an authority rejection — fail closed, never a null payload.
   */
  describe("Configuration & Read-Model Contract (#07 step 2)", () => {
    let transport: MockTransport;
    let client: PaperForgeClient;

    beforeEach(() => {
      transport = new MockTransport();
      client = new PaperForgeClient({ transport });
    });

    it("configList emits `config list --json` and unwraps the PFResult data", async () => {
      transport.executeHandler = () =>
        JSON.stringify({ ok: true, data: { fields: [{ key: "system_dir" }] } });
      const data = await client.configList();
      expect(transport.calls.map((c) => c.argv)).toEqual([
        ["config", "list", "--json"],
      ]);
      expect(data.fields).toEqual([{ key: "system_dir" }]);
    });

    it("configSet emits `config set <key> <value> --json` and invalidates the cache", async () => {
      let reads = 0;
      transport.executeHandler = (argv) => {
        if (argv[1] === "set")
          return JSON.stringify({ ok: true, data: { changed: true } });
        reads += 1;
        return JSON.stringify({ ok: true, data: { n: reads } });
      };
      const probed = await client.memoryStatus();
      await client.configSet("system_dir", "/vault/System");
      const probed2 = await client.memoryStatus();
      expect(transport.calls[0].argv).toEqual(["memory", "status", "--json"]);
      expect(transport.calls[1].argv).toEqual([
        "config",
        "set",
        "system_dir",
        "/vault/System",
        "--json",
      ]);
      expect(probed2).not.toEqual(probed);
    });

    it("configMigrate emits the dry-run flag in the right position and returns the real Python wire DTO", async () => {
      transport.executeHandler = () =>
        JSON.stringify({
          ok: true,
          data: {
            schema_version: 1,
            revision: "r1",
            unknown_keys: [],
            changed: false,
            dry_run: true,
            warnings: [],
          },
        });
      const result = await client.configMigrate(true);
      // Runtime returned DTO equals the real Python wire, not just the
      // transport fixture shape.
      expect(result).toEqual({
        schema_version: 1,
        revision: "r1",
        unknown_keys: [],
        changed: false,
        dry_run: true,
        warnings: [],
      });
      await client.configMigrate(false);
      expect(transport.calls.map((c) => c.argv)).toEqual([
        ["config", "migrate", "--dry-run", "--json"],
        ["config", "migrate", "--json"],
      ]);
    });

    it("configValidate and credentialAvailable emit their authority argv", async () => {
      transport.executeHandler = (argv) => {
        if (argv[0] === "auth")
          return JSON.stringify({
            ok: true,
            data: { credentials: [{ state: "available" }] },
          });
        return JSON.stringify({ ok: true, data: { state: "ok" } });
      };
      expect(await client.configValidate()).toEqual({ state: "ok" });
      expect(await client.credentialAvailable("ocr")).toBe(true);
      expect(transport.calls.map((c) => c.argv)).toEqual([
        ["config", "validate", "--json"],
        ["auth", "status", "ocr", "--json"],
      ]);
    });

    it("embedStatus and memoryStatus emit exact argv and cache within TTL", async () => {
      let calls = 0;
      transport.executeHandler = () => {
        calls += 1;
        return JSON.stringify({ ok: true, data: { model: "m" } });
      };
      await client.embedStatus();
      await client.embedStatus();
      await client.memoryStatus();
      await client.memoryStatus();
      expect(calls).toBe(2);
      expect(transport.calls.map((c) => c.argv)).toEqual([
        ["embed", "status", "--json"],
        ["memory", "status", "--json"],
      ]);
    });

    it("authSetSecret passes the secret ONLY via ExecuteOptions.stdin, never argv", async () => {
      transport.executeHandler = () =>
        JSON.stringify({ ok: true, data: { stored: true } });
      const saved = await client.authSetSecret("embedding", "sk-secret-123");
      expect(saved).toBe(true);
      const call = transport.calls[0];
      expect(call.argv).toEqual([
        "auth",
        "set",
        "embedding",
        "--stdin",
        "--replace",
        "--json",
      ]);
      expect(call.argv.join(" ")).not.toContain("sk-secret-123");
      expect(call.options?.stdin).toBe("sk-secret-123\n");
    });

    it("authSetSecret({replace:false}) — the legacy-migration shape — never overwrites a live keyring value", async () => {
      transport.executeHandler = () =>
        JSON.stringify({ ok: true, data: { stored: true } });
      await client.authSetSecret("ocr", "legacy-copy", { replace: false });
      expect(transport.calls[0].argv).toEqual([
        "auth",
        "set",
        "ocr",
        "--stdin",
        "--json",
      ]);
      expect(transport.calls[0].options?.stdin).toBe("legacy-copy\n");
    });

    it("authSetSecret invalidates cached credential/descriptor reads (mutation contract)", async () => {
      let available = false;
      transport.executeHandler = (argv) => {
        if (argv[0] === "auth" && argv[1] === "status") {
          return JSON.stringify({
            ok: true,
            data: {
              credentials: [{ state: available ? "available" : "missing" }],
            },
          });
        }
        return JSON.stringify({ ok: true, data: { stored: true } });
      };
      // First read: unavailable, cached for 60s.
      expect(await client.credentialAvailable("ocr")).toBe(false);
      // Save the key — the mutation must bump the epoch.
      await client.authSetSecret("ocr", "sk-1");
      available = true;
      // Second read MUST hit the transport again, not the stale cache.
      expect(await client.credentialAvailable("ocr")).toBe(true);
      const statusCalls = transport.calls.filter(
        (c) => c.argv[0] === "auth" && c.argv[1] === "status"
      );
      expect(statusCalls.length).toBe(2);
    });

    it("memoryRestoreBackup and runtimeHealth emit their authority argv", async () => {
      transport.executeHandler = () => JSON.stringify({ ok: true, data: {} });
      await client.memoryRestoreBackup();
      await client.runtimeHealth();
      expect(transport.calls.map((c) => c.argv)).toEqual([
        ["memory", "restore-backup", "--json"],
        ["runtime-health", "--json"],
      ]);
    });

    it("backendVersion parses the plain version line from exact argv", async () => {
      transport.executeHandler = () => "paperforge 1.2.3\n";
      const v = await client.backendVersion();
      expect(transport.calls[0].argv).toEqual(["--version"]);
      expect(v).toBe("1.2.3");
    });

    it("doctor and repair emit their authority argv; repair invalidates", async () => {
      let reads = 0;
      transport.executeHandler = (argv) => {
        if (argv[0] === "repair") {
          return JSON.stringify({ ok: true, data: { fixed: 2 } });
        }
        reads += 1;
        return JSON.stringify({ ok: true, data: { n: reads } });
      };
      expect(await client.doctor()).toEqual({ n: 1 });
      await client.repair();
      expect(transport.calls.map((c) => c.argv)).toEqual([
        ["doctor", "--json"],
        ["repair", "--fix", "--fix-paths", "--json"],
      ]);
      // repair is a mutation — cached reads must refetch.
      const after = await client.embedStatus();
      expect(after).toEqual({ n: 2 });
    });

    it("doctor with failing checks returns the report (ok:false), not backend_error", async () => {
      const transportErr: any = new Error(
        "PaperForge command failed (exit code 1): doctor"
      );
      transportErr.exitCode = 1;
      transportErr.stdout = JSON.stringify({
        ok: false,
        command: "doctor",
        version: "1",
        data: { checks: [{ category: "Vault", status: "fail", message: "x" }] },
        error: null,
      });
      transport.executeHandler = () => {
        throw transportErr;
      };
      expect(await client.doctor()).toEqual({
        checks: [{ category: "Vault", status: "fail", message: "x" }],
        ok: false,
      });
    });

    it("doctor still rejects a structured authority error", async () => {
      const transportErr: any = new Error("exit 1");
      transportErr.stdout = JSON.stringify({
        ok: false,
        data: null,
        error: { code: "internal_error", message: "boom" },
      });
      transport.executeHandler = () => {
        throw transportErr;
      };
      await expect(client.doctor()).rejects.toThrow("boom");
    });

    it("dashboardStats emits its authority argv (single stats authority)", async () => {
      transport.executeHandler = () =>
        JSON.stringify({ ok: true, data: { stats: { papers: 3 } } });
      const body = await client.dashboardStats();
      expect(transport.calls[0].argv).toEqual(["dashboard", "--json"]);
      expect((body as any).stats.papers).toBe(3);
    });

    it("memoryRestoreBackup invalidates cached read models (mutation contract)", async () => {
      let version = 1;
      transport.executeHandler = (argv) => {
        if (argv[0] === "memory" && argv[1] === "status") {
          return JSON.stringify({
            ok: true,
            data: { paper_count_db: version },
          });
        }
        return JSON.stringify({ ok: true, data: {} });
      };
      const before = await client.memoryStatus();
      version = 2;
      await client.memoryRestoreBackup();
      const after = await client.memoryStatus();
      expect(after).not.toEqual(before);
      expect(after.paper_count_db).toBe(2);
    });

    it("rc=1 + structured ok:false stdout preserves the authority reason (real machine contract)", async () => {
      // The Python config contract emits a STRUCTURED ok:false PFResult on
      // stdout together with a non-zero exit code. NodeProcessTransport
      // rejects non-zero exits attaching err.stdout; the client must
      // recover the machine-readable authority reason from that stdout
      // instead of losing it to a generic "exit code 1" error (legacy
      // config-client behavior, preserved here).
      const transportErr: any = new Error(
        "PaperForge command failed (exit code 1): config validate"
      );
      transportErr.exitCode = 1;
      transportErr.stdout = JSON.stringify({
        ok: false,
        command: "config.validate",
        version: "1",
        data: null,
        error: {
          code: "validation_error",
          message: "config.migration_required",
          details: {},
        },
      });
      transport.executeHandler = () => {
        throw transportErr;
      };
      await expect(client.configValidate()).rejects.toThrow(
        "config.migration_required"
      );
    });

    it("rc=1 with ok:true stdout is a protocol contradiction — the transport error wins", async () => {
      const transportErr: any = new Error("exit 1");
      transportErr.exitCode = 1;
      transportErr.stdout = JSON.stringify({ ok: true, data: { state: "ok" } });
      transport.executeHandler = () => {
        throw transportErr;
      };
      await expect(client.configValidate()).rejects.toThrow("exit 1");
    });

    it("transport failure without structured stdout rethrows the transport error", async () => {
      transport.executeHandler = () => {
        throw new Error("spawn ENOENT");
      };
      await expect(client.configValidate()).rejects.toThrow("spawn ENOENT");
    });

    it("resolved ok:false PFResult is an authority rejection (fail closed)", async () => {
      transport.executeHandler = () =>
        JSON.stringify({
          ok: false,
          data: null,
          error: {
            code: "config.migration_required",
            message: "migrate first",
          },
        });
      await expect(client.configValidate()).rejects.toThrow("migrate first");
    });
  });

  describe("probeAll expectedVersion", () => {
    it("carries the plugin version into probe all and keys the cache by it", async () => {
      const seen: string[][] = [];
      transport.executeHandler = (argv) => {
        seen.push([...argv]);
        return JSON.stringify({
          schema_version: 2,
          module: "all",
          modules: {},
        });
      };

      await client.probeAll({ expectedVersion: "2.0.0-rc.5" });
      await client.probeAll({ expectedVersion: "2.0.0-rc.5" });
      await client.probeAll({ expectedVersion: "2.0.0-rc.4" });

      const probeCalls = seen.filter(
        (argv) => argv.includes("probe") && argv.includes("all")
      );
      expect(probeCalls).toHaveLength(2);
      expect(probeCalls[0]).toEqual(
        expect.arrayContaining([
          "probe",
          "all",
          "--json",
          "--expected-version",
          "2.0.0-rc.5",
        ])
      );
      expect(probeCalls[1]).toEqual(
        expect.arrayContaining([
          "probe",
          "all",
          "--json",
          "--expected-version",
          "2.0.0-rc.4",
        ])
      );
    });
  });
});
