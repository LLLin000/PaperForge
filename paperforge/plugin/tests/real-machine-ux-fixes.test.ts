/**
 * @vitest-environment jsdom
 */
import * as fs from "fs";
import * as path from "path";
import { describe, expect, it, vi } from "vitest";
import "obsidian-test-mocks/jest-setup";
import { isPaperMissingPdf } from "../src/constants";
import { setLanguage, t } from "../src/i18n";
import { PaperForgeFloatingOrb } from "../src/views/floating-orb";
import PaperForgePlugin from "../src/main";
import { PaperForgeStatusView } from "../src/views/dashboard";
import { PaperForgeBasesView } from "../src/views/paperforge-base-view";

function ensureObsidianDomHelpers(): void {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  if (typeof proto.empty !== "function") {
    proto.empty = function (this: HTMLElement) {
      this.innerHTML = "";
    };
  }
  if (typeof proto.createEl !== "function") {
    proto.createEl = function (
      this: HTMLElement,
      tag: string,
      opts?: { cls?: string; text?: string; attr?: Record<string, string> }
    ) {
      const el = this.ownerDocument.createElement(tag);
      if (opts?.cls) el.className = opts.cls;
      if (opts?.text !== undefined) el.textContent = opts.text;
      if (opts?.attr) {
        for (const [k, v] of Object.entries(opts.attr)) {
          el.setAttribute(k, String(v));
        }
      }
      this.appendChild(el);
      return el;
    };
  }
  if (typeof proto.createDiv !== "function") {
    proto.createDiv = function (
      this: HTMLElement,
      opts?: { cls?: string; text?: string; attr?: Record<string, string> }
    ) {
      return (
        this as unknown as {
          createEl: (t: string, o?: unknown) => HTMLElement;
        }
      ).createEl("div", opts);
    };
  }
  if (typeof proto.createSpan !== "function") {
    proto.createSpan = function (
      this: HTMLElement,
      opts?: { cls?: string; text?: string; attr?: Record<string, string> }
    ) {
      return (
        this as unknown as {
          createEl: (t: string, o?: unknown) => HTMLElement;
        }
      ).createEl("span", opts);
    };
  }
}

describe("Real-machine UX fixes (missing-PDF SSOT, Fetch Details live streaming, zoom anchoring, IF/Q min width)", () => {
  it("isPaperMissingPdf serves as a single source of truth across all missing signals", () => {
    expect(isPaperMissingPdf({ has_pdf: false })).toBe(true);
    expect(isPaperMissingPdf({ has_pdf: true, pdf_file_missing: true })).toBe(
      true
    );
    expect(isPaperMissingPdf({ has_pdf: true, index_status: "no_pdf" })).toBe(
      true
    );
    expect(isPaperMissingPdf({ has_pdf: true, index_status: "indexed" })).toBe(
      false
    );
    expect(isPaperMissingPdf(null)).toBe(false);
  });

  it("FloatingOrb streams external fetch batches live without developer jargon", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const onUnlock = vi.fn();
    const orb = new PaperForgeFloatingOrb({
      container,
      isZh: true,
    });

    orb.beginExternalFetchBatch([
      {
        id: "refill:K1",
        query: "10.1000/test1",
        title: "Paper One",
        doi: "10.1000/test1",
        targetZoteroKey: "K1",
      },
      {
        id: "refill:K2",
        query: "10.1000/test2",
        title: "Paper Two",
        doi: "10.1000/test2",
        targetZoteroKey: "K2",
      },
    ]);

    expect(container.textContent).not.toContain("与项目树解耦");
    expect(container.textContent).toContain("Paper One");
    expect(container.textContent).toContain("Paper Two");

    orb.updateExternalFetchItem("refill:K1", {
      stage: "done",
      stepLabel: "已完成",
      statusText: "已下载 PDF 并写回 Zotero",
      resolvedKey: "K1",
    });
    orb.updateExternalFetchItem("refill:K2", {
      stage: "needs_login",
      stepLabel: "需登录/验证",
      statusText: "命中网站验证或需要学校 WebVPN 登录",
      nextActionHint: "请点「在 Chrome 打开」完成登录或验证后自动重试。",
    });
    orb.finishExternalFetchBatch({
      total: 2,
      ok: 1,
      needsLogin: 1,
      failed: 0,
      onUnlockChrome: onUnlock,
    });

    const text = container.textContent ?? "";
    expect(text).toContain("已完成");
    expect(text).toContain("需登录/验证");
    expect(text).toContain("在 Chrome 打开");
    expect(text).toContain("完成 1/2");
    expect(text).toContain("需 Chrome 登录 1");

    const unlockSummaryBtn = container.querySelector<HTMLButtonElement>(
      '[data-pf-testid="floating-orb-fetch-summary-unlock"]'
    );
    expect(unlockSummaryBtn).toBeTruthy();
    unlockSummaryBtn?.click();
    expect(onUnlock).toHaveBeenCalledTimes(1);

    orb.destroy();
    container.remove();
  });

  it("styles.css enforces overflow-anchor: none on PDF scroll & stage and min-width on IF/分区 column", () => {
    const css = fs.readFileSync(
      path.resolve(__dirname, "../styles.css"),
      "utf8"
    );
    expect(css).toMatch(/\.pf-pdf-scroll\s*\{[^}]*overflow-anchor:\s*none/);
    expect(css).toMatch(
      /\.pf-pdf-pages-stage\s*\{[^}]*overflow-anchor:\s*none/
    );
    expect(css).toMatch(
      /\.pf-base-th-impact_factor[^{]*\{[^}]*min-width:\s*120px/
    );
  });

  it("Statusbar Popover unifies missing-PDF onto isPaperMissingPdf SSOT and aligns vector/needs_repair counts", () => {
    setLanguage({} as never, "zh");
    const host = {
      settings: {
        local_embedding_enabled: true,
        vector_db_provider_type: "onnx_local",
      },
      _lastLocalStatus: {
        model_ready: true,
        ocr_done: 2,
        embedded_papers: 2,
        pending_papers: 0,
      },
      _baseSnapshotCache: {
        rows: {
          K1: {
            zotero_key: "K1",
            has_pdf: true,
            ocr_status: "done",
            index_status: "indexed",
            valid_vector_count: 10,
          },
          K2: {
            zotero_key: "K2",
            has_pdf: true,
            ocr_status: "done",
            index_status: "needs_repair",
            valid_vector_count: 5,
          },
          K3: {
            zotero_key: "K3",
            has_pdf: true,
            pdf_file_missing: true,
            ocr_status: "pending",
            index_status: "no_pdf",
          },
          K4: {
            zotero_key: "K4",
            has_pdf: false,
            ocr_status: "pending",
          },
        },
      },
      _settingTab: {
        _capabilityState: { ocr: { reason: { code: "ocr.ready" } } },
      },
      _recentDaemonNotices: [],
      _lastAutoSyncError: null,
      _statusPopoverFilter: "all",
      _ocrAutoUpgradePausedByUser: false,
      _ocrAutoUpgradeInFlight: false,
      _upgradePlanCache: null,
      _ocrUpgradesReport: null,
      getActiveBackgroundTasks: () => [],
      _closeStatusPopover: vi.fn(),
      _refreshStatusPopoverIfOpen: vi.fn(),
      _updateStatusBar: vi.fn(),
      _syncFloatingOrb: vi.fn(),
      openLiteratureBase: vi.fn(),
      openSettingsControlCenter: vi.fn(),
      openModuleSettings: vi.fn(),
      pauseAllBackgroundTasks: vi.fn(),
      pauseEmbedBuild: vi.fn(),
      resumeEmbedBuild: vi.fn(),
      triggerLocalOcrRepair: vi.fn(),
      triggerManualSync: vi.fn(),
    };
    const props = (
      PaperForgePlugin.prototype as unknown as {
        _buildActivityPopoverProps: () => {
          paperCount: number | null;
          ocrStatusText: string | null;
          embedStatusText: string | null;
          embedStatusTone: string;
        };
      }
    )._buildActivityPopoverProps.call(host);

    expect(props.paperCount).toBe(4);
    expect(props.ocrStatusText).toContain("已解析 2/2 篇");
    expect(props.ocrStatusText).toContain("2 篇无 PDF");
    expect(props.embedStatusText).toContain("已索引 1 篇");
    expect(props.embedStatusText).toContain("待修复 1");
    expect(props.embedStatusTone).toBe("warn");
  });

  it("Global Sidebar localizes tooltips, aligns KPI counts with SSOT, and makes 待修复 clickable", () => {
    ensureObsidianDomHelpers();
    setLanguage({} as never, "zh");
    const openLiteratureBase = vi.fn();
    const view = Object.create(PaperForgeStatusView.prototype) as Record<
      string,
      any
    >;
    const root = document.createElement("div");
    view.containerEl = root;
    view._contentEl = root;
    view.app = {
      vault: { adapter: {} },
      workspace: { trigger: vi.fn() },
      plugins: {
        plugins: {
          paperforge: {
            openLiteratureBase,
            settings: { agent_platform: "opencode" },
          },
        },
      },
    };
    view._baseSnapshot = {
      rows: {
        K1: {
          zotero_key: "K1",
          has_pdf: true,
          ocr_status: "done",
          index_status: "indexed",
          valid_vector_count: 8,
        },
        K2: {
          zotero_key: "K2",
          has_pdf: true,
          ocr_status: "done",
          index_status: "needs_repair",
          valid_vector_count: 4,
        },
        K3: {
          zotero_key: "K3",
          has_pdf: true,
          pdf_file_missing: true,
          ocr_status: "pending",
        },
      },
    };
    view._cachedStats = { papers: 3 };
    view._cachedItems = Object.values(view._baseSnapshot.rows);
    view._librarySnapshotHost = null;
    view._librarySnapshotSig = "";
    view._backendUnavailable = false;
    view._showingLoadFailure = false;
    view._recoveryState = null;

    expect(t("dash_refresh_status")).toBe("刷新状态");
    expect(t("dash_open_settings")).toBe("PaperForge 设置");
    expect(t("run_in_agent").replace("{0}", "Claude Code")).toBe(
      "在 Claude Code 中精读"
    );
    expect(t("agent_state_configured_idle")).toBe(
      "已配置 · 打开 AI 对话即生效"
    );

    const host = document.createElement("div");
    view._renderLibraryCompanion(host);

    const kpiVals = Array.from(host.querySelectorAll(".pf-lib-kpi-val")).map(
      (el) => el.textContent
    );
    expect(kpiVals).toEqual(["3", "2", "1"]);

    const repairChip = host.querySelector<HTMLButtonElement>(
      '[data-pf-testid="library-radar-needs-repair"]'
    );
    expect(repairChip).toBeTruthy();
    expect(repairChip?.textContent).toContain("待修复 1");
    repairChip?.click();
    expect(openLiteratureBase).toHaveBeenCalledWith({ filter: "needs_repair" });

    const repairLegendBtn = host.querySelector<HTMLButtonElement>(
      '[data-pf-testid="sidebar-filter-needs-repair"]'
    );
    expect(repairLegendBtn).toBeTruthy();
    repairLegendBtn?.click();
    expect(openLiteratureBase).toHaveBeenCalledTimes(2);
  });

  it("Card view 预览 / 操作 is a clickable button opening SidePeek and bulk selection toggles has-bulk-dock", () => {
    ensureObsidianDomHelpers();
    setLanguage({} as never, "zh");
    const view = Object.create(PaperForgeBasesView.prototype) as Record<
      string,
      any
    >;
    const togglePeek = vi.fn();
    view.app = { vault: {}, workspace: {} };
    view.plugin = {
      app: { vault: {}, workspace: {} },
      isOcrRunningForKey: () => false,
      getBaseSnapshotCache: () => ({ rows: {} }),
      layerStack: { register: vi.fn(), unregister: vi.fn() },
    };
    view._orgTree = { folders: [] };
    view._memoryCache = new Map();
    view._abstractCache = new Map();
    view._isViewingInbox = () => false;
    view._folderNamesForPaper = () => [];
    view._toggleSidePeekForRow = togglePeek;
    view._deriveIndexStatus = () => "indexed";
    view._isRowMissingPdf = (r: any) => isPaperMissingPdf(r);
    view._renderReadingProgressPill = () => {};
    view._selectedKeys = new Set<string>();
    view._currentFlatItems = [];
    view._flatItemByKey = new Map();
    view._renderedSelectedKeys = new Set<string>();
    view._rowElByKey = new Map();
    view._rowCbByKey = new Map();
    view._openDockPopover = null;
    view._tableWrapEl = document.createElement("div");
    view._cardsWrapEl = document.createElement("div");
    view._selectionSlotEl = document.createElement("div");
    view._dockBarEl = null;
    view._dockCountTextEl = null;
    view._dockMoveBtnEl = null;
    view._dockExportBtnEl = null;
    view._dockFillBtnEl = null;
    view._dockFillCancelBtnEl = null;
    view._dockDiagBtnEl = null;
    view._dockParseBtnEl = null;
    view._dockPopoverEl = null;

    const row = {
      zotero_key: "CARD1",
      title: "Card Title",
      has_pdf: true,
      ocr_status: "done",
      index_status: "indexed",
      valid_vector_count: 5,
      user_ann_count: 0,
      agent_ann_count: 0,
      main_note_path: "Notes/CARD1.md",
    };
    const flatItems = [{ row, groupLabel: null }];
    const card = view._buildPaperCard(row, 0, flatItems, true, true);
    const previewBtn = card.querySelector<HTMLButtonElement>(
      '[data-pf-testid="card-quick-preview"]'
    );
    expect(previewBtn).toBeTruthy();
    expect(previewBtn?.tagName).toBe("BUTTON");
    expect(previewBtn?.textContent).toBe("预览 / 操作");
    previewBtn?.click();
    expect(togglePeek).toHaveBeenCalledWith(row);

    view._currentFlatItems = flatItems;
    view._selectedKeys.add("CARD1");
    view._syncSelectionUi();
    expect(view._tableWrapEl.classList.contains("has-bulk-dock")).toBe(true);
    expect(view._cardsWrapEl.classList.contains("has-bulk-dock")).toBe(true);

    view._selectedKeys.clear();
    view._syncSelectionUi();
    expect(view._tableWrapEl.classList.contains("has-bulk-dock")).toBe(false);
    expect(view._cardsWrapEl.classList.contains("has-bulk-dock")).toBe(false);
  });

  it("paperforge:base-focus-filter supports needs_repair and empty inbox renders empty-inbox state", () => {
    setLanguage({} as never, "zh");
    const src = fs.readFileSync(
      path.resolve(__dirname, "../src/views/paperforge-base-view.ts"),
      "utf8"
    );
    expect(src).toMatch(
      /p\.filter\s*===\s*"needs_repair"[\s\S]*?status:\s*"needs_repair"/
    );
    expect(src).toContain(
      'const isEmptyInbox = !hasFilterConds && filters.smartView === "inbox";'
    );
    expect(src).toContain('"empty-inbox"');

    const dashSrc = fs.readFileSync(
      path.resolve(__dirname, "../src/views/dashboard.ts"),
      "utf8"
    );
    expect(dashSrc).toContain(
      "粘贴到 Claude / Cursor / Codex 等 AI 助手即可开始"
    );
    expect(dashSrc).toContain("点开查看详情，原始 PDF 与笔记未受损");
    expect(dashSrc).toContain("pf-living-memory-facet-grid");
    expect(dashSrc).not.toContain('label: "PaperForge Settings"');
    expect(dashSrc).not.toContain('label: "Refresh"');
    expect(dashSrc).not.toContain("No paper data available.");
    expect(dashSrc).not.toContain("fs.readFileSync(pathsA.source_path");
  });

  it("Wave 3: main.ts IPC dedup + QuickKey _paddleocr_configured + release-notes + i18n copy", () => {
    const mainSrc = fs.readFileSync(
      path.resolve(__dirname, "../src/main.ts"),
      "utf8"
    );
    expect(mainSrc).toContain(
      "this.refreshAgentPresence({ minIntervalMs: 3000 })"
    );
    expect(mainSrc).toContain("this._upgradePlanInFlight");
    expect(mainSrc).toContain("settingsRec._paddleocr_configured");
    expect(mainSrc).not.toContain("settingsRec.paddleocr_configured");
    expect(mainSrc).toContain(
      "本地服务尚未启动，请先在「概览」点击开启后再保存密钥"
    );

    const rn = fs.readFileSync(
      path.resolve(__dirname, "../src/release-notes.json"),
      "utf8"
    );
    expect(rn).not.toContain("纯 Rust 守护进程");
    expect(rn).not.toContain("FTS5");
    expect(rn).not.toContain("原文 / 覆盖 / 双语 / 并排");
    expect(rn).toContain("原文 / 译文 / 并排");

    const i18nSrc = fs.readFileSync(
      path.resolve(__dirname, "../src/i18n.ts"),
      "utf8"
    );
    expect(i18nSrc).toContain('dash_row_memory: "阅读记忆"');
    expect(i18nSrc).not.toContain("记忆数据库结构不兼容");
    expect(i18nSrc).not.toContain("向量存储结构不兼容");
    expect(i18nSrc).toContain("更新语义搜索索引（按含义搜论文）");
    expect(i18nSrc).toContain("本地服务正在更新重启，几秒后自动恢复。");
  });

  it("Wave 3: virtual scroll reuses pooled TR elements and quick-switcher caches normalized index", () => {
    const baseSrc = fs.readFileSync(
      path.resolve(__dirname, "../src/views/paperforge-base-view.ts"),
      "utf8"
    );
    expect(baseSrc).toContain("_virtualRowPool");
    expect(baseSrc).toContain("_reuseOrCreateRow");
    expect(baseSrc).toContain("_virtualLastIsScrolled");

    const qsSrc = fs.readFileSync(
      path.resolve(__dirname, "../src/views/quick-switcher.ts"),
      "utf8"
    );
    expect(qsSrc).toContain("_getSearchEntries");
    expect(qsSrc).toContain("scoreIndexedPaperQuickMatch");
    expect(qsSrc).toContain('command: "Esc"');
    expect(qsSrc).not.toMatch(/scored\.sort[\s\S]*?localeCompare/);
  });
});
