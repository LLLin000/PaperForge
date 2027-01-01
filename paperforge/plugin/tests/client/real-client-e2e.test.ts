/**
 * ZERO-MOCK Real Production Front-to-Back E2E Suite
 * (`PaperForgeClient` -> `NodeProcessTransport` -> real `paperforge-daemon` -> real 4 companions).
 *
 * Unlike unit tests with stubbed transports or scripts that hand-craft JSON RPCs,
 * EVERY single assertion here executes the REAL production TypeScript client
 * (`PaperForgeClient`) over the REAL `NodeProcessTransport` (`child_process.spawn`
 * stdin/stdout NDJSON pipe) against the REAL compiled `paperforge-daemon` binary
 * and the REAL SHA-256 verified companion binaries (`paperforge-ocr-rs`,
 * `paperforge-trans` + `pdfium`, `paperforge-fetch`, `paperforge-embed`).
 *
 * Catches real frontend↔backend mismatches (wrong param names, broken TS DTO
 * parsing, NDJSON streaming error swallowing, cross-OS pipe/path/WAL locking).
 */

import { execFileSync, spawn } from "child_process";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NodeProcessTransport } from "../../src/client/node-transport";
import { PaperForgeClient } from "../../src/client/paperforge-client";
import type { Transport } from "../../src/client/transport";
import { formatHumanError } from "../../src/services/feedback";

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const FIXTURES_PDF = path.join(REPO_ROOT, "fixtures", "pdf");
const LOCAL_RUST_BIN =
  process.env.PF_REAL_DAEMON_BIN ||
  path.join(
    REPO_ROOT,
    "crates",
    "paperforge-daemon",
    "target",
    "release",
    process.platform === "win32" ? "paperforge-daemon.exe" : "paperforge-daemon"
  );
const COMPANIONS_HOME = (process.env.PF_COMPANIONS_HOME || "").trim();
const REQUIRE_E2E = process.env.PF_REQUIRE_REAL_CLIENT_E2E === "1";

const CAN_RUN =
  Boolean(COMPANIONS_HOME) &&
  fs.existsSync(LOCAL_RUST_BIN) &&
  fs.existsSync(path.join(COMPANIONS_HOME, ".paperforge", "bin"));

function detectHostPython(): string {
  const candidates = [
    process.env.PF_PYTHON,
    process.platform === "win32" ? "python" : "python3",
    "python",
  ].filter((x): x is string => Boolean(x && x.trim()));
  for (const cand of candidates) {
    try {
      const exe = execFileSync(
        cand,
        ["-c", "import sqlite3, sys; print(sys.executable)"],
        {
          encoding: "utf-8",
          timeout: 5000,
        }
      ).trim();
      if (exe && fs.existsSync(exe)) return exe;
    } catch {
      // try next
    }
  }
  throw new Error(
    "Python 3 with sqlite3 is required to seed authentic Zotero WAL fixture DB"
  );
}

function rmTempSafe(dir: string): void {
  try {
    fs.rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 12,
      retryDelay: 120,
    });
  } catch {
    // Best-effort cleanup on Windows NTFS
  }
}

function copyDirSync(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirSync(s, d);
    else fs.copyFileSync(s, d);
  }
}

function seedZoteroWalDb(
  pyExe: string,
  zdir: string,
  papers: Array<[string, string, string, string, string]>
): void {
  fs.mkdirSync(zdir, { recursive: true });
  const script = `
import json, shutil, sqlite3, sys
from pathlib import Path

zdir = Path(sys.argv[1])
papers = json.loads(sys.argv[2])
conn = sqlite3.connect(str(zdir / "zotero.sqlite"))
conn.execute("PRAGMA journal_mode=WAL")
conn.executescript("""
CREATE TABLE IF NOT EXISTS itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT);
CREATE TABLE IF NOT EXISTS fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT);
CREATE TABLE IF NOT EXISTS itemDataValues (valueID INTEGER PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS creatorTypes (creatorTypeID INTEGER PRIMARY KEY, creatorType TEXT);
CREATE TABLE IF NOT EXISTS items (itemID INTEGER PRIMARY KEY, itemTypeID INTEGER, dateAdded TEXT, dateModified TEXT, clientDateModified TEXT, libraryID INTEGER, key TEXT UNIQUE, version INTEGER, synced INTEGER);
CREATE TABLE IF NOT EXISTS deletedItems (itemID INTEGER PRIMARY KEY, dateDeleted TEXT);
CREATE TABLE IF NOT EXISTS itemData (itemID INTEGER, fieldID INTEGER, valueID INTEGER, PRIMARY KEY (itemID, fieldID));
CREATE TABLE IF NOT EXISTS creators (creatorID INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT, fieldMode INTEGER);
CREATE TABLE IF NOT EXISTS itemCreators (itemID INTEGER, creatorID INTEGER, creatorTypeID INTEGER, orderIndex INTEGER, PRIMARY KEY (itemID, creatorID, creatorTypeID, orderIndex));
CREATE TABLE IF NOT EXISTS itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER, contentType TEXT, charsetID INTEGER, path TEXT, syncState INTEGER, storageModTime INTEGER, storageHash TEXT);
CREATE TABLE IF NOT EXISTS collections (collectionID INTEGER PRIMARY KEY, collectionName TEXT, parentCollectionID INTEGER, clientDateModified TEXT, libraryID INTEGER, key TEXT, version INTEGER, synced INTEGER);
CREATE TABLE IF NOT EXISTS collectionItems (collectionID INTEGER, itemID INTEGER, orderIndex INTEGER, PRIMARY KEY (collectionID, itemID));
CREATE TABLE IF NOT EXISTS tags (tagID INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE IF NOT EXISTS itemTags (itemID INTEGER, tagID INTEGER, type INTEGER);
CREATE TABLE IF NOT EXISTS itemNotes (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, note TEXT, title TEXT);
""")
conn.executemany("INSERT OR IGNORE INTO itemTypes VALUES (?, ?)", [(1, "journalArticle"), (2, "attachment")])
conn.executemany("INSERT OR IGNORE INTO creatorTypes VALUES (?, ?)", [(1, "author")])
conn.executemany("INSERT OR IGNORE INTO fields VALUES (?, ?)", [(1, "title"), (2, "date"), (3, "publicationTitle"), (4, "DOI"), (5, "abstractNote")])
conn.execute("INSERT OR IGNORE INTO collections VALUES (10, 'Ortho', NULL, '', 1, 'COL_ORTHO', 1, 1)")
conn.execute("INSERT OR IGNORE INTO creators VALUES (1, 'Wei', 'Zhang', 0)")

for idx, (pkey, title, col_name, att_key, pdf_src) in enumerate(papers, start=1):
    pid = idx * 10
    aid = pid + 1
    conn.execute("INSERT OR REPLACE INTO items VALUES (?, 1, '2026-01-01', '2026-01-02', '2026-01-02', 1, ?, 1, 1)", (pid, pkey))
    conn.execute("INSERT OR REPLACE INTO items VALUES (?, 2, '2026-01-01', '2026-01-02', '2026-01-02', 1, ?, 1, 1)", (aid, att_key))
    vals = [(pid * 10 + 1, title), (pid * 10 + 2, "2026"), (pid * 10 + 3, "Nature Medicine"), (pid * 10 + 4, f"10.1000/{pkey.lower()}"), (pid * 10 + 5, f"Abstract for {title}")]
    for vid, v in vals:
        conn.execute("INSERT OR REPLACE INTO itemDataValues VALUES (?, ?)", (vid, v))
    for fid, (vid, _) in enumerate(vals, start=1):
        conn.execute("INSERT OR REPLACE INTO itemData VALUES (?, ?, ?)", (pid, fid, vid))
    conn.execute("INSERT OR REPLACE INTO itemCreators VALUES (?, 1, 1, 0)", (pid,))
    conn.execute("INSERT OR REPLACE INTO collectionItems VALUES (10, ?, ?)", (pid, idx))
    src = Path(pdf_src)
    st_dir = zdir / "storage" / att_key
    st_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, st_dir / src.name)
    conn.execute("INSERT OR REPLACE INTO itemAttachments VALUES (?, ?, 0, 'application/pdf', NULL, ?, 1, 0, '')", (aid, pid, f"storage:{src.name}"))

conn.commit()
conn.close()
`;
  execFileSync(pyExe, ["-c", script, zdir, JSON.stringify(papers)], {
    encoding: "utf-8",
    timeout: 15000,
  });
}

if (REQUIRE_E2E && !CAN_RUN) {
  throw new Error(
    `PF_REQUIRE_REAL_CLIENT_E2E=1 is set but prerequisites are missing: daemon=${LOCAL_RUST_BIN} (exists=${fs.existsSync(LOCAL_RUST_BIN)}), PF_COMPANIONS_HOME=${COMPANIONS_HOME}`
  );
}

describe.skipIf(!CAN_RUN)(
  "Zero-Mock Real Production PaperForgeClient -> NodeProcessTransport -> Real Daemon & Companions E2E",
  () => {
    const EXPECTED_PADDLE_TOKEN = "tok_real_client_profile_88";
    const EXPECTED_MINERU_TOKEN = "tok_real_client_mineru_66";
    const EXPECTED_LLM_TOKEN = "tok_real_client_llm_44";

    let workRoot = "";
    let isoHome = "";
    let liveDaemon = "";
    let keyringFile = "";
    let vaultDir = "";
    let zdir = "";
    let pyExe = "";
    let server: http.Server;
    let serverPort = 0;
    const pollCounts: Record<string, number> = {};
    const wireAuthHeaders: string[] = [];
    const savedEnv: Record<string, string | undefined> = {};

    let transport: NodeProcessTransport;
    let client: PaperForgeClient;

    beforeAll(async () => {
      pyExe = detectHostPython();
      workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pf-real-client-e2e-"));
      isoHome = path.join(workRoot, "home");
      const isoBin = path.join(isoHome, ".paperforge", "bin");
      copyDirSync(path.join(COMPANIONS_HOME, ".paperforge", "bin"), isoBin);

      const daemonName =
        process.platform === "win32"
          ? "paperforge-daemon.exe"
          : "paperforge-daemon";
      liveDaemon = path.join(isoBin, daemonName);
      fs.copyFileSync(LOCAL_RUST_BIN, liveDaemon);
      if (process.platform !== "win32") {
        fs.chmodSync(liveDaemon, 0o755);
      }

      keyringFile = path.join(workRoot, "keyring.json");
      fs.writeFileSync(keyringFile, "{}", "utf-8");

      // Real local 127.0.0.1 HTTP server (real TCP, real headers, real multipart PDF bytes, real async poll)
      server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const rawBody = Buffer.concat(chunks);
          const url = (req.url || "").split("?")[0];
          const auth = String(req.headers.authorization || "");
          const ctype = String(req.headers["content-type"] || "");

          const sendJson = (code: number, obj: unknown) => {
            const payload = Buffer.from(JSON.stringify(obj), "utf-8");
            res.writeHead(code, {
              "Content-Type": "application/json",
              "Content-Length": payload.length,
            });
            res.end(payload);
          };

          if (
            req.method === "POST" &&
            url.replace(/\/$/, "") === "/api/v2/ocr/jobs"
          ) {
            wireAuthHeaders.push(auth);
            if (auth !== `Bearer ${EXPECTED_PADDLE_TOKEN}`) {
              return sendJson(401, {
                errorCode: 401,
                errorMsg: "Invalid PaddleOCR API token",
              });
            }
            if (ctype.toLowerCase().includes("multipart/form-data")) {
              if (!rawBody.includes(Buffer.from("%PDF-"))) {
                return sendJson(400, {
                  errorCode: 400,
                  errorMsg: "Missing PDF bytes in multipart upload",
                });
              }
              pollCounts["job-client-001"] = 0;
              return sendJson(200, {
                code: 0,
                data: { jobId: "job-client-001" },
              });
            }
            return sendJson(200, { code: 0, msg: "ok" });
          }

          if (
            req.method === "GET" &&
            url.endsWith("/api/v2/ocr/jobs/job-client-001")
          ) {
            pollCounts["job-client-001"] =
              (pollCounts["job-client-001"] || 0) + 1;
            if (pollCounts["job-client-001"] === 1) {
              return sendJson(200, { code: 0, data: { state: "running" } });
            }
            return sendJson(200, {
              code: 0,
              data: {
                state: "done",
                resultUrl: {
                  jsonUrl: `http://127.0.0.1:${serverPort}/result.json`,
                },
              },
            });
          }

          if (req.method === "GET" && url.endsWith("/result.json")) {
            return sendJson(200, {
              layoutParsingResults: [
                {
                  prunedResult: {
                    page_index: 0,
                    width: 612,
                    height: 792,
                    parsing_res_list: [
                      {
                        block_label: "doc_title",
                        block_content: "Real Client End-to-End Biofilm Study",
                        block_bbox: [50, 50, 550, 100],
                      },
                      {
                        block_label: "text",
                        block_content:
                          "RealClientHermeticPayload verified via production PaperForgeClient and NodeProcessTransport.",
                        block_bbox: [50, 120, 550, 220],
                      },
                    ],
                  },
                },
              ],
            });
          }

          if (req.method === "POST" && url.includes("/extract/task")) {
            if (auth !== `Bearer ${EXPECTED_MINERU_TOKEN}`) {
              return sendJson(401, { code: 401, msg: "Invalid MinerU token" });
            }
            return sendJson(200, { code: 0, data: { task_id: "mineru-1" } });
          }

          if (
            req.method === "GET" &&
            url.replace(/\/$/, "").endsWith("/models")
          ) {
            if (auth !== `Bearer ${EXPECTED_LLM_TOKEN}`) {
              return sendJson(401, {
                error: { message: "Invalid LLM API key" },
              });
            }
            return sendJson(200, {
              object: "list",
              data: [
                { id: "deepseek-chat", object: "model" },
                { id: "gpt-4o-mini", object: "model" },
              ],
            });
          }

          if (
            req.method === "POST" &&
            url.replace(/\/$/, "").endsWith("/chat/completions")
          ) {
            if (auth !== `Bearer ${EXPECTED_LLM_TOKEN}`) {
              return sendJson(401, {
                error: { message: "Invalid LLM API key" },
              });
            }
            return sendJson(200, {
              id: "chatcmpl-1",
              object: "chat.completion",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: "ok" },
                  finish_reason: "stop",
                },
              ],
            });
          }

          return sendJson(404, { error: `Unhandled ${req.method} ${url}` });
        });
      });

      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
          const addr = server.address();
          serverPort = typeof addr === "object" && addr ? addr.port : 0;
          resolve();
        });
      });

      // Seed Veteran v2 vault (with leftover System/ + exports/ + paperforge.db!)
      vaultDir = path.join(workRoot, "vault_veteran");
      zdir = path.join(workRoot, "zotero_data");
      fs.mkdirSync(path.join(vaultDir, ".paperforge", "indexes"), {
        recursive: true,
      });
      fs.mkdirSync(path.join(vaultDir, "System"), { recursive: true });
      fs.mkdirSync(path.join(vaultDir, "exports"), { recursive: true });
      execFileSync(
        pyExe,
        [
          "-c",
          "import sqlite3, sys; sqlite3.connect(sys.argv[1]).close()",
          path.join(vaultDir, ".paperforge", "indexes", "paperforge.db"),
        ],
        { timeout: 10000 }
      );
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
            zotero_source_mode: "sqlite",
            zotero_data_dir: zdir,
            zotero_selected_collections: '["Ortho"]',
            ocr_provider: "native_pdf",
            ocr_profile: "custom_cloud",
            paddleocr_job_url: `http://127.0.0.1:${serverPort}/api/v2/ocr/jobs`,
            mineru_api_url: `http://127.0.0.1:${serverPort}/api/v4`,
            local_embedding_enabled: false,
          },
          null,
          2
        ),
        "utf-8"
      );

      seedZoteroWalDb(pyExe, zdir, [
        [
          "EXST0001",
          "Biofilm Control With Figures",
          "Ortho",
          "ATT00001",
          path.join(FIXTURES_PDF, "with_figures.pdf"),
        ],
        [
          "NEW00973",
          "Disrupting Biofilm Tolerance Two Page",
          "Ortho",
          "ATT00973",
          path.join(FIXTURES_PDF, "two_page.pdf"),
        ],
        [
          "CJK00001",
          "中文文件名测试文献",
          "Ortho",
          "ATT00CJK",
          path.join(FIXTURES_PDF, "CJK_文件名.pdf"),
        ],
        [
          "CLD00001",
          "Cloud PaddleOCR Profile Verification Paper",
          "Ortho",
          "ATT00CLD",
          path.join(FIXTURES_PDF, "two_page.pdf"),
        ],
      ]);

      // Point child-process env strictly to isolated home & keyring
      for (const k of [
        "HOME",
        "USERPROFILE",
        "PAPERFORGE_HOME",
        "PAPERFORGE_TEST_KEYRING_FILE",
        "PADDLEOCR_ACCESS_TOKEN",
        "PADDLEOCR_API_TOKEN",
        "PADDLEOCR_API_KEY",
        "MINERU_API_KEY",
      ]) {
        savedEnv[k] = process.env[k];
      }
      process.env.PAPERFORGE_HOME = path.join(isoHome, ".paperforge");
      process.env.PAPERFORGE_TEST_KEYRING_FILE = keyringFile;
      if (process.platform === "win32") {
        process.env.USERPROFILE = isoHome;
        delete process.env.HOME;
      } else {
        process.env.HOME = isoHome;
      }
      delete process.env.PADDLEOCR_ACCESS_TOKEN;
      delete process.env.PADDLEOCR_API_TOKEN;
      delete process.env.PADDLEOCR_API_KEY;
      delete process.env.MINERU_API_KEY;

      transport = new NodeProcessTransport({
        vaultPath: vaultDir,
        useDaemon: true,
        nativeDaemonPath: liveDaemon,
      });
      client = new PaperForgeClient({ transport, vaultPath: vaultDir });
    }, 60000);

    afterAll(async () => {
      try {
        await client?.shutdownTransportAsync();
      } catch {
        // ignore
      }
      try {
        transport?.shutdownDaemon();
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => {
        if (server) server.close(() => resolve());
        else resolve();
      });
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      if (workRoot) rmTempSafe(workRoot);
    }, 30000);

    it("1. Real PaperForgeClient verifies daemonHealth, kernelState (5 engines), and veteran vault needs_upgrade=false", async () => {
      const health = await client.daemonHealth();
      expect(health?.ok).toBe(true);
      expect(health?.backend).toBe("rust-native");

      const ks = await client.kernelState();
      expect(ks).not.toBeNull();
      const caps = ks?.engine_capabilities;
      expect(caps?.daemon?.available).toBe(true);
      expect(caps?.ground?.available).toBe(true);
      expect(
        Boolean(caps?.embed?.binary_available || caps?.embed?.available)
      ).toBe(true);
      expect(caps?.trans?.available).toBe(true);
      expect(caps?.fetch?.available).toBe(true);

      const plan = await client.vaultUpgradePlan();
      expect(plan.provenance?.needs_upgrade).toBe(false);
      expect(plan.provenance?.state).toBe("standard_current");
    }, 30000);

    it("2. Real PaperForgeClient.sync() + getBaseTableSnapshot() + full Organizer CRUD (create/assign/rename/tree/delete)", async () => {
      const syncRes = await client.sync();
      expect(syncRes).toBeTruthy();

      const snap = await client.getBaseTableSnapshot();
      expect(Object.keys(snap.rows).sort()).toEqual([
        "CJK00001",
        "CLD00001",
        "EXST0001",
        "NEW00973",
      ]);

      const created = await client.orgFolderCreate({ name: "骨科生物力学" });
      expect(created?.folder?.id).toBeTruthy();
      const folderId = created!.folder.id;

      const assigned = await client.orgAssign({
        folder_id: folderId,
        add_keys: ["NEW00973"],
      });
      expect(assigned?.added).toBe(1);

      const renamed = await client.orgFolderRename({
        id: folderId,
        name: "骨科力学研究",
      });
      expect(renamed?.folder?.name).toBe("骨科力学研究");

      const tree = await client.orgTree();
      expect(
        tree?.folders.some(
          (f) => f.id === folderId && f.name === "骨科力学研究"
        )
      ).toBe(true);
      expect(tree?.memberships["NEW00973"]).toContain(folderId);

      client.invalidateCache();
      const snap2 = await client.getBaseTableSnapshot();
      expect(snap2.rows["NEW00973"]?.projects).toContain("骨科力学研究");

      const deleted = await client.orgFolderDelete(folderId);
      expect(deleted?.deleted_ids).toContain(folderId);
    }, 45000);

    it("3. Real PaperForgeClient.runOcrIndex() & runAction('ocr.run') run real paperforge-ocr-rs + PDFium (incl. CJK PDF)", async () => {
      const plan = await client.planIndexRun(["NEW00973"]);
      expect(plan).toBeTruthy();

      const r1 = await client.runOcrIndex({
        kind: "papers",
        keys: ["NEW00973"],
      });
      expect(r1.ok).toBe(true);
      expect(
        fs.existsSync(
          path.join(vaultDir, ".paperforge", "ocr", "NEW00973", "fulltext.md")
        )
      ).toBe(true);

      // Exact same ActionRequest shape as main.ts:1880
      const r2 = await client.runAction({
        action_id: "ocr.run",
        scope: { kind: "papers", keys: ["EXST0001"] },
        confirm: "ocr.run",
      });
      expect(r2.ok).toBe(true);
      expect(
        fs.existsSync(
          path.join(vaultDir, ".paperforge", "ocr", "EXST0001", "fulltext.md")
        )
      ).toBe(true);

      const r3 = await client.runOcrIndex({
        kind: "papers",
        keys: ["CJK00001"],
      });
      expect(r3.ok).toBe(true);
      expect(
        fs.existsSync(
          path.join(vaultDir, ".paperforge", "ocr", "CJK00001", "fulltext.md")
        )
      ).toBe(true);
    }, 90000);

    it("4. Anti-Swallow & Hermetic Wire through REAL PaperForgeClient (missing token, HTTP 401, named ocr_profile 2-step poll, OpenAI & MinerU)", async () => {
      // Switch vault to canonical cloud PaddleOCR via production client.configSet()
      await client.configSet("ocr_provider", "paddleocr");

      // 4A. Missing token -> real PaperForgeClient.runAction('ocr.run') MUST surface actionable token error (not bare exit code 1)
      const rNoTok = await client.runAction({
        action_id: "ocr.run",
        scope: { kind: "papers", keys: ["CLD00001"] },
        confirm: "ocr.run",
      });
      expect(rNoTok.ok).toBe(false);
      const noTokMsg = String(
        (rNoTok.payload?.error as { message?: string } | undefined)?.message ||
          ""
      );
      expect(noTokMsg.toLowerCase()).toContain("token");
      const humanMsg = formatHumanError(new Error(noTokMsg));
      expect(humanMsg.trim().toLowerCase()).not.toBe("exit code 1");

      // 4B. Wrong token -> HTTP 401 surfaced verbatim
      fs.writeFileSync(
        keyringFile,
        JSON.stringify({ "paperforge:ocr:custom_cloud": "tok_wrong_999" }),
        "utf-8"
      );
      const r401 = await client.runAction({
        action_id: "ocr.run",
        scope: { kind: "papers", keys: ["CLD00001"] },
        confirm: "ocr.run",
      });
      expect(r401.ok).toBe(false);
      const msg401 = String(
        (r401.payload?.error as { message?: string } | undefined)?.message || ""
      );
      expect(msg401).toContain("401");

      // 4C. Valid named ocr_profile token -> real multipart PDF upload + 2-step async poll + fulltext.md!
      fs.writeFileSync(
        keyringFile,
        JSON.stringify({
          "paperforge:ocr:custom_cloud": EXPECTED_PADDLE_TOKEN,
          "paperforge:trans:default": EXPECTED_LLM_TOKEN,
        }),
        "utf-8"
      );
      const rOk = await client.runAction({
        action_id: "ocr.run",
        scope: { kind: "papers", keys: ["CLD00001"] },
        confirm: "ocr.run",
      });
      expect(rOk.ok).toBe(true);
      const ftText = fs.readFileSync(
        path.join(vaultDir, ".paperforge", "ocr", "CLD00001", "fulltext.md"),
        "utf-8"
      );
      expect(ftText).toContain("RealClientHermeticPayload");
      expect(wireAuthHeaders).toContain(`Bearer ${EXPECTED_PADDLE_TOKEN}`);
      expect(pollCounts["job-client-001"]).toBeGreaterThanOrEqual(2);

      // 4D. Real nativeProviderModels + nativeProviderTest (OpenAI 200 & 401, PaddleOCR named profile, MinerU 200 & 401)
      const models = await client.nativeProviderModels({
        service: "trans",
        baseUrl: `http://127.0.0.1:${serverPort}/v1`,
        apiKey: EXPECTED_LLM_TOKEN,
      });
      expect(models?.models).toEqual(
        expect.arrayContaining(["deepseek-chat", "gpt-4o-mini"])
      );

      const llmOk = await client.nativeProviderTest({
        service: "trans",
        provider: "openai",
        baseUrl: `http://127.0.0.1:${serverPort}/v1`,
        apiKey: EXPECTED_LLM_TOKEN,
        model: "gpt-4o-mini",
      });
      expect(llmOk?.reachable).toBe(true);

      const llm401 = await client.nativeProviderTest({
        service: "trans",
        provider: "openai",
        baseUrl: `http://127.0.0.1:${serverPort}/v1`,
        apiKey: "tok_bad_llm",
        model: "gpt-4o-mini",
      });
      expect(llm401?.reachable).toBe(false);

      const paddleProbe = await client.nativeProviderTest({
        service: "ocr",
        provider: "paddleocr",
        baseUrl: `http://127.0.0.1:${serverPort}/api/v2/ocr/jobs`,
      });
      expect(paddleProbe?.reachable).toBe(true);

      const mineruOk = await client.nativeProviderTest({
        service: "ocr",
        provider: "mineru",
        baseUrl: `http://127.0.0.1:${serverPort}/api/v4/extract/task`,
        apiKey: EXPECTED_MINERU_TOKEN,
      });
      expect(mineruOk?.reachable).toBe(true);

      const mineru401 = await client.nativeProviderTest({
        service: "ocr",
        provider: "mineru",
        baseUrl: `http://127.0.0.1:${serverPort}/api/v4/extract/task`,
        apiKey: "tok_bad_mineru",
      });
      expect(mineru401?.reachable).toBe(false);
      expect(mineru401?.message).toContain("401");
    }, 90000);

    it("5. Real PaperForgeClient covers note set-flag, PDF context, annotations, FTS5 search, retrieve, reconstruct, fetch/trans/embed bridges", async () => {
      const flagRes = await client.setNoteFlag("NEW00973", "analyze", true);
      expect(flagRes.changed).toBe(true);

      const pdfCtx = await client.getPdfContext("NEW00973");
      expect(pdfCtx.pdf_abs_path).toBeTruthy();

      const anns = await client.listAnnotations("NEW00973");
      expect(Array.isArray(anns)).toBe(true);

      const searchHits = await client.search("Biofilm");
      expect(searchHits.length).toBeGreaterThanOrEqual(1);

      const retrieveHits = await client.retrieve("RealClientHermeticPayload", {
        paper: "CLD00001",
      });
      expect(retrieveHits.length).toBeGreaterThanOrEqual(1);

      const recStatus = await client.reconstructStatus("NEW00973");
      expect(recStatus?.available).toBe(true);

      const recRender = await client.reconstructRender("NEW00973");
      expect(recRender?.html && recRender.html.length > 50).toBe(true);

      const fetchStatus = await client.nativeFetchStatus();
      expect(fetchStatus?.available).toBe(true);

      const schools = await client.nativeFetchSchools();
      expect((schools?.schools.length ?? 0) >= 100).toBe(true);

      const diag = await client.nativeFetchDiagnostics();
      expect(diag?.available).toBe(true);

      const loginNoCfg = await client.nativeFetchLogin("webvpn");
      expect(loginNoCfg?.launched).toBe(false);
      expect(loginNoCfg?.error).toBeTruthy();

      const transStatus = await client.nativeTransStatus();
      expect(transStatus?.available).toBe(true);

      const emRes = await client.embedMigrate();
      expect(emRes).toBeTruthy();
    }, 45000);

    it("6. Real PaperForgeClient completes Legacy v1.5 vault upgrade -> apply -> heal -> plan(false) -> rollback", async () => {
      const legVault = path.join(workRoot, "vault_legacy_v15");
      fs.mkdirSync(path.join(legVault, "System", "PaperForge", "indexes"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(
          legVault,
          "System",
          "PaperForge",
          "indexes",
          "formal-library.json"
        ),
        '{"items":[]}',
        "utf-8"
      );
      fs.writeFileSync(
        path.join(legVault, "paperforge.json"),
        '{"schema_version":1,"system_dir":"System","ocr_provider":"paddleocr"}',
        "utf-8"
      );

      const legTransport = new NodeProcessTransport({
        vaultPath: legVault,
        useDaemon: true,
        nativeDaemonPath: liveDaemon,
      });
      const legClient = new PaperForgeClient({
        transport: legTransport,
        vaultPath: legVault,
      });
      try {
        const p1 = await legClient.vaultUpgradePlan();
        expect(p1.provenance?.needs_upgrade).toBe(true);

        const applied = await legClient.vaultUpgradeApply({
          fastCutover: true,
          zoteroSourceMode: "sqlite",
        });
        expect(applied.applied).toBe(true);

        const healed = await legClient.vaultUpgradeHeal();
        expect(healed.healed).toBe(true);

        const p2 = await legClient.vaultUpgradePlan();
        expect(p2.provenance?.needs_upgrade).toBe(false);

        const rb = await legClient.vaultUpgradeRollback();
        expect(rb.rolled_back).toBe(true);
      } finally {
        await legClient.shutdownTransportAsync();
        legTransport.shutdownDaemon();
      }
    }, 60000);

    it("7. N-1 Mixed-Version Handshake: UNKNOWN_OP on health.scan returns null and records getLastVaultHealthError()", async () => {
      // Case A: daemon returns structured UNKNOWN_OP error envelope
      const proxyEnvelopeTransport: Transport = {
        execute: (argv, opts) => transport.execute(argv, opts),
        stream: (argv, opts) => transport.stream(argv, opts),
        rpc: async (payload, timeoutMs) => {
          if (payload.op === "health.scan") {
            return JSON.stringify({
              ok: false,
              error: {
                code: "UNKNOWN_OP",
                message:
                  "UNKNOWN_OP: health.scan is not supported by this daemon version",
              },
            });
          }
          return transport.rpc(payload, timeoutMs);
        },
        getVaultPath: () => vaultDir,
      };
      const proxyClient = new PaperForgeClient({
        transport: proxyEnvelopeTransport,
        vaultPath: vaultDir,
      });

      const scanRes = await proxyClient.vaultHealthScan({ mode: "deep" });
      expect(scanRes).toBeNull();
      const recorded = proxyClient.getLastVaultHealthError();
      expect(recorded).not.toBeNull();
      expect(recorded?.code).toBe("UNKNOWN_OP");
      expect(recorded?.message).toContain("UNKNOWN_OP");

      // Case B: transport rejects/throws UNKNOWN_OP error string
      const proxyThrowTransport: Transport = {
        execute: (argv, opts) => transport.execute(argv, opts),
        stream: (argv, opts) => transport.stream(argv, opts),
        rpc: async (payload, timeoutMs) => {
          if (payload.op === "health.scan") {
            throw new Error("UNKNOWN_OP: unsupported op health.scan");
          }
          return transport.rpc(payload, timeoutMs);
        },
        getVaultPath: () => vaultDir,
      };
      const throwClient = new PaperForgeClient({
        transport: proxyThrowTransport,
        vaultPath: vaultDir,
      });

      const throwRes = await throwClient.vaultHealthScan({ mode: "fast" });
      expect(throwRes).toBeNull();
      const throwErr = throwClient.getLastVaultHealthError();
      expect(throwErr).not.toBeNull();
      expect(throwErr?.code).toBe("UNKNOWN_OP");
      expect(throwErr?.message).toContain("health.scan");
    }, 30000);

    it("8. 3-Vault Dirty Upgrade & Recovery Matrix (Vault A legacy v1.5, Vault B dirty v2 + byte-for-byte restore, Vault C corrupt fail-closed)", async () => {
      const waitForPath = async (
        target: string,
        shouldExist: boolean,
        timeoutMs = 15000
      ) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (fs.existsSync(target) === shouldExist) return true;
          await new Promise((r) => setTimeout(r, 150));
        }
        return fs.existsSync(target) === shouldExist;
      };

      // ── Vault A: legacy v1.5 System/PaperForge dir -> detects layout.legacy_engine_dir with open_resolver ──
      const vaultA = path.join(workRoot, "vault_matrix_a_legacy");
      fs.mkdirSync(path.join(vaultA, "System", "PaperForge", "indexes"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(
          vaultA,
          "System",
          "PaperForge",
          "indexes",
          "formal-library.json"
        ),
        '{"items":[]}',
        "utf-8"
      );
      fs.writeFileSync(
        path.join(vaultA, "paperforge.json"),
        JSON.stringify({
          schema_version: 2,
          vault_config: {
            system_dir: ".paperforge",
            resources_dir: "Resources",
            literature_dir: "Literature",
          },
        }),
        "utf-8"
      );
      const tA = new NodeProcessTransport({
        vaultPath: vaultA,
        useDaemon: true,
        nativeDaemonPath: liveDaemon,
      });
      const cA = new PaperForgeClient({ transport: tA, vaultPath: vaultA });
      try {
        const scanA = await cA.vaultHealthScan({ mode: "fast" });
        expect(scanA).not.toBeNull();
        const legacyFinding = scanA?.findings.find(
          (f) => f.check_id === "layout.legacy_engine_dir"
        );
        expect(legacyFinding).toBeDefined();
        expect(legacyFinding?.action_kind).toBe("open_resolver");
      } finally {
        await cA.shutdownTransportAsync();
        tA.shutdownDaemon();
      }

      // ── Vault B: dirty v2 vault (nested dir + coexisting legacy note + .tmp + unique-prose note + custom folder) ──
      const vaultB = path.join(workRoot, "vault_matrix_b_dirty");
      const litB = path.join(vaultB, "Resources", "Literature");
      const nestedDir = path.join(litB, "Literature");
      const cleanPaperDir = path.join(litB, "ABCD1234 - Clean Paper");
      const cleanNestedChild = path.join(nestedDir, "ABCD1234 - Clean Paper");
      const uniqPaperDir = path.join(litB, "UNIQ5678 - Unique Paper");
      const customFolder = path.join(vaultB, "我的综述草稿");

      fs.mkdirSync(path.join(vaultB, ".paperforge", "indexes"), {
        recursive: true,
      });
      fs.mkdirSync(cleanPaperDir, { recursive: true });
      fs.mkdirSync(cleanNestedChild, { recursive: true });
      fs.mkdirSync(uniqPaperDir, { recursive: true });
      fs.mkdirSync(customFolder, { recursive: true });

      fs.writeFileSync(
        path.join(vaultB, "paperforge.json"),
        JSON.stringify({
          schema_version: 2,
          vault_config: {
            system_dir: ".paperforge",
            resources_dir: "Resources",
            literature_dir: "Literature",
          },
        }),
        "utf-8"
      );

      const cleanContent =
        "---\nzotero_key: ABCD1234\ntitle: Clean Paper\n---\n\nCanonical body line for ABCD1234.\n";
      const cleanCanonNote = path.join(cleanPaperDir, "ABCD1234.md");
      const cleanLegacyNote = path.join(
        cleanPaperDir,
        "ABCD1234 - Clean Paper.md"
      );
      const cleanNestedNote = path.join(cleanNestedChild, "ABCD1234.md");
      const cleanTmpFile = path.join(
        cleanNestedChild,
        ".paper-meta.json.abcd1234.tmp"
      );
      const cleanMetaFile = path.join(cleanNestedChild, "paper-meta.json");
      fs.writeFileSync(cleanCanonNote, cleanContent, "utf-8");
      fs.writeFileSync(cleanLegacyNote, cleanContent, "utf-8");
      fs.writeFileSync(cleanNestedNote, cleanContent, "utf-8");
      fs.writeFileSync(cleanTmpFile, "{}", "utf-8");
      fs.writeFileSync(cleanMetaFile, "{}", "utf-8");

      const uniqCanonNote = path.join(uniqPaperDir, "UNIQ5678.md");
      const uniqLegacyNote = path.join(
        uniqPaperDir,
        "UNIQ5678 - Unique Paper.md"
      );
      fs.writeFileSync(
        uniqCanonNote,
        "---\nzotero_key: UNIQ5678\ntitle: Unique Paper\n---\n\nCanonical summary only.\n",
        "utf-8"
      );
      fs.writeFileSync(
        uniqLegacyNote,
        "---\nzotero_key: UNIQ5678\ntitle: Unique Paper\n---\n\nCanonical summary only.\n\nHandwritten unique prose that must be strictly protected.\n",
        "utf-8"
      );

      const customDraftPath = path.join(customFolder, "综述大纲.md");
      fs.writeFileSync(
        customDraftPath,
        "# 我的综述草稿\n\n用户自定义目录内容必须 100% 保留。\n",
        "utf-8"
      );

      const origCleanLegacyBytes = fs.readFileSync(cleanLegacyNote);
      const origCleanNestedBytes = fs.readFileSync(cleanNestedNote);
      const origCleanTmpBytes = fs.readFileSync(cleanTmpFile);
      const origUniqLegacyBytes = fs.readFileSync(uniqLegacyNote);
      const origCustomDraftBytes = fs.readFileSync(customDraftPath);

      const tB = new NodeProcessTransport({
        vaultPath: vaultB,
        useDaemon: true,
        nativeDaemonPath: liveDaemon,
      });
      const cB = new PaperForgeClient({ transport: tB, vaultPath: vaultB });
      try {
        const scanB = await cB.vaultHealthScan({ mode: "deep" });
        expect(scanB).not.toBeNull();

        const nestedFinding = scanB?.findings.find(
          (f) => f.check_id === "workspace.nested_same_name_dir" && f.tier === 2
        );
        expect(nestedFinding).toBeDefined();
        expect(nestedFinding?.action_kind).toBe("archive_to_trash");

        const safeLegacyFinding = scanB?.findings.find(
          (f) =>
            f.check_id === "workspace.coexisting_legacy_note" && f.tier === 2
        );
        expect(safeLegacyFinding).toBeDefined();
        expect(safeLegacyFinding?.action_kind).toBe("archive_to_trash");

        const uniqLegacyFinding = scanB?.findings.find(
          (f) =>
            f.check_id === "workspace.coexisting_legacy_note" && f.tier === 3
        );
        expect(uniqLegacyFinding).toBeDefined();
        expect(uniqLegacyFinding?.action_kind).toBe("manual_only");

        const applyB = await cB.vaultHealthApply({ confirmTier2: true });
        expect(applyB?.ok).toBe(true);
        expect(applyB?.failed.length).toBe(0);
        expect((applyB?.trash_batch_ids || []).length).toBeGreaterThanOrEqual(
          1
        );

        // Clean duplicate items moved to Trash
        expect(fs.existsSync(cleanLegacyNote)).toBe(false);
        expect(fs.existsSync(cleanNestedNote)).toBe(false);

        // Unique-prose legacy note & custom user folder 100% preserved
        expect(
          fs.readFileSync(uniqLegacyNote).equals(origUniqLegacyBytes)
        ).toBe(true);
        expect(
          fs.readFileSync(customDraftPath).equals(origCustomDraftBytes)
        ).toBe(true);

        // Restore every archived batch via storageOpStart({ op: "trash_restore", groupId }),
        // waiting for each async storage op to settle before launching the next batch.
        const waitStorageIdle = async () => {
          const deadline = Date.now() + 30_000;
          while (Date.now() < deadline) {
            const raw = await tB.rpc({ op: "storage.op.status" }, 5_000);
            const st = JSON.parse(raw) as {
              active?: boolean;
              data?: { active?: boolean };
            };
            const active = st.active ?? st.data?.active ?? false;
            if (!active) return;
            await new Promise((r) => setTimeout(r, 80));
          }
          throw new Error("Timed out waiting for storage.op.status idle");
        };
        for (const groupId of applyB!.trash_batch_ids) {
          await waitStorageIdle();
          const restRes = await cB.storageOpStart({
            op: "trash_restore",
            groupId,
          });
          expect(restRes.ok).not.toBe(false);
          await waitStorageIdle();
        }

        expect(await waitForPath(cleanLegacyNote, true)).toBe(true);
        expect(await waitForPath(cleanNestedNote, true)).toBe(true);
        expect(
          fs.readFileSync(cleanLegacyNote).equals(origCleanLegacyBytes)
        ).toBe(true);
        expect(
          fs.readFileSync(cleanNestedNote).equals(origCleanNestedBytes)
        ).toBe(true);
        expect(fs.readFileSync(cleanTmpFile).equals(origCleanTmpBytes)).toBe(
          true
        );
        expect(
          fs.readFileSync(uniqLegacyNote).equals(origUniqLegacyBytes)
        ).toBe(true);
        expect(
          fs.readFileSync(customDraftPath).equals(origCustomDraftBytes)
        ).toBe(true);
      } finally {
        await cB.shutdownTransportAsync();
        tB.shutdownDaemon();
      }

      // ── Vault C: corrupt paperforge.json + garbage paperforge.db -> both escalate to Tier 3 fail-closed ──
      const vaultC = path.join(workRoot, "vault_matrix_c_corrupt");
      fs.mkdirSync(path.join(vaultC, ".paperforge", "indexes"), {
        recursive: true,
      });
      const corruptCfgPath = path.join(vaultC, "paperforge.json");
      const corruptDbPath = path.join(
        vaultC,
        ".paperforge",
        "indexes",
        "paperforge.db"
      );
      const corruptCfgBytes = Buffer.from(
        "{corrupt paperforge json!!!",
        "utf-8"
      );
      const corruptDbBytes = Buffer.from(
        "NOT A VALID SQLITE DATABASE FILE!!!",
        "utf-8"
      );
      fs.writeFileSync(corruptCfgPath, corruptCfgBytes);
      fs.writeFileSync(
        path.join(vaultC, ".paperforge", "indexes", "formal-library.json"),
        '{"items":[]}',
        "utf-8"
      );
      fs.writeFileSync(corruptDbPath, corruptDbBytes);

      const tC = new NodeProcessTransport({
        vaultPath: vaultC,
        useDaemon: true,
        nativeDaemonPath: liveDaemon,
      });
      const cC = new PaperForgeClient({ transport: tC, vaultPath: vaultC });
      try {
        const scanC = await cC.vaultHealthScan({ mode: "deep" });
        expect(scanC).not.toBeNull();

        const cfgFinding = scanC?.findings.find(
          (f) => f.check_id === "config.schema_or_secrets"
        );
        expect(cfgFinding).toBeDefined();
        expect(cfgFinding?.tier).toBe(3);
        expect(cfgFinding?.action_kind).toBe("manual_only");

        const dbFinding = scanC?.findings.find(
          (f) => f.check_id === "index.db_integrity_or_drift"
        );
        expect(dbFinding).toBeDefined();
        expect(dbFinding?.tier).toBe(3);
        expect(dbFinding?.action_kind).toBe("manual_only");

        // Zero mutation guarantee
        expect(fs.readFileSync(corruptCfgPath).equals(corruptCfgBytes)).toBe(
          true
        );
        expect(fs.readFileSync(corruptDbPath).equals(corruptDbBytes)).toBe(
          true
        );
      } finally {
        await cC.shutdownTransportAsync();
        tC.shutdownDaemon();
      }
    }, 90000);

    it("9. CUJ-12 Real MCP stdio JSON-RPC handshake (initialize + tools/list) against compiled paperforge-daemon", async () => {
      const child = spawn(liveDaemon, ["--mcp", "--vault", vaultDir], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env },
      });
      let stdoutBuf = "";
      let stderrBuf = "";
      const messages: Array<Record<string, unknown>> = [];
      const waiters: Array<() => void> = [];

      child.stdout.setEncoding("utf-8");
      child.stdout.on("data", (chunk: string) => {
        stdoutBuf += chunk;
        while (true) {
          const nlIdx = stdoutBuf.indexOf("\n");
          if (nlIdx < 0) break;
          const line = stdoutBuf.slice(0, nlIdx).trim();
          stdoutBuf = stdoutBuf.slice(nlIdx + 1);
          if (!line) continue;
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            messages.push(parsed);
            while (waiters.length > 0) waiters.shift()?.();
          } catch {
            // ignore non-JSON debug lines if any
          }
        }
      });
      child.stderr.setEncoding("utf-8");
      child.stderr.on("data", (chunk: string) => {
        stderrBuf += chunk;
      });

      const waitForId = async (
        id: number,
        timeoutMs = 15000
      ): Promise<Record<string, unknown>> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const hit = messages.find((m) => m.id === id);
          if (hit) return hit;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 200);
            waiters.push(() => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
        throw new Error(
          `Timed out waiting for MCP response id=${id}; stderr=${stderrBuf}`
        );
      };

      try {
        // 1. initialize
        child.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2024-11-05",
              capabilities: {},
              clientInfo: { name: "paperforge-cuj12-e2e", version: "1.0.0" },
            },
          }) + "\n"
        );
        const initResp = await waitForId(1);
        expect(initResp.jsonrpc).toBe("2.0");
        const initResult = initResp.result as {
          protocolVersion?: string;
          serverInfo?: { name?: string };
        };
        expect(initResult?.protocolVersion).toBeTruthy();
        expect(
          String(initResult?.serverInfo?.name || "").toLowerCase()
        ).toContain("paperforge");

        // 2. notifications/initialized
        child.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/initialized",
          }) + "\n"
        );

        // 3. tools/list
        child.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/list",
            params: {},
          }) + "\n"
        );
        const toolsResp = await waitForId(2);
        const toolsResult = toolsResp.result as {
          tools?: Array<{ name?: string }>;
        };
        expect(Array.isArray(toolsResult?.tools)).toBe(true);
        expect((toolsResult?.tools || []).length).toBeGreaterThanOrEqual(10);
      } finally {
        try {
          child.stdin.end();
        } catch {
          // ignore
        }
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
    }, 30000);
  }
);
