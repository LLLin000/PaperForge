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

import { execFileSync } from "child_process";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NodeProcessTransport } from "../../src/client/node-transport";
import { PaperForgeClient } from "../../src/client/paperforge-client";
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
  }
);
