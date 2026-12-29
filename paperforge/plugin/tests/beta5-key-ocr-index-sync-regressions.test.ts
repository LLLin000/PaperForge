import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../src/constants";
import { PaperForgeConfirmModal } from "../src/views/modals";
import { PaperForgeFloatingOrb } from "../src/views/floating-orb";

describe("v2.1.14-beta.5 key persistence, OCR progress, direct indexing & sidebar/orb sync", () => {
  it("keeps 100% of settings-v21-layout persisted keys & configuredFlags in DEFAULT_SETTINGS so saveSettings never strips them across updates", () => {
    const layoutPath = path.resolve(__dirname, "../src/settings-v21-layout.ts");
    const src = fs.readFileSync(layoutPath, "utf-8");
    const discovered = new Set<string>([
      "_trans_configured",
      "_paddleocr_configured",
      "_vector_db_configured",
      "_easyscholar_configured",
      "engine_download_consented",
    ]);
    const patterns = [
      /persistConfigField\(\s*[^,]+,\s*"([a-zA-Z0-9_]+)"/g,
      /writeSetting\(\s*[^,]+,\s*"([a-zA-Z0-9_]+)"/g,
      /(?:configuredFlag|baseField|modelField):\s*"([a-zA-Z0-9_]+)"/g,
    ];
    for (const re of patterns) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(src)) !== null) {
        if (m[1]) discovered.add(m[1]);
      }
    }
    expect(discovered.size).toBeGreaterThanOrEqual(12);
    const missing = [...discovered].filter(
      (k) => !Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, k)
    );
    expect(
      missing,
      `Keys written by Settings UI are missing from DEFAULT_SETTINGS (would be stripped on reload/update): ${missing.join(", ")}`
    ).toEqual([]);
  });

  it("requestIndexRun runs directly without confirmation modal and submits explicit embed job when needs_ocr is 0", async () => {
    const main = await import("../src/main");
    const PaperForgePlugin = (main as unknown as { default: any }).default;

    const modalSpy = vi
      .spyOn(PaperForgeConfirmModal.prototype, "open")
      .mockImplementation(() => undefined);

    const daemonSubmitJob = vi.fn(async () => ({
      accepted: true,
      job: {
        job_id: "job_embed_1",
        vault: "/tmp/v",
        kind: "embed",
        status: "running",
        current: 0,
        total: 10,
        progress_pct: 12,
        phase: "embed",
        item_id: "K_DONE",
        started_at: Date.now() / 1000,
      },
    }));
    const daemonTriggerAutoEmbed = vi.fn(async () => true);

    const plugin = Object.create(PaperForgePlugin.prototype);
    plugin._daemonJobs = new Map();
    plugin._ocrRunning = false;
    plugin._indexRunLocal = false;
    plugin._ocrProgress = { current: 0, total: 0, key: "" };
    plugin._refreshSettingTabIfOpen = vi.fn();
    plugin._emitStateChanged = vi.fn();
    plugin.getClient = () => ({
      isOperationActive: () => false,
      planIndexRun: vi.fn(async () => ({
        total_selected: 1,
        needs_ocr_keys: [],
        skip_ocr_keys: ["K_DONE"],
        needs_ocr_pages: 0,
        ocr_configured: true,
        target_label: "已索引",
        upload_disclosure: "",
      })),
      daemonSubmitJob,
      daemonTriggerAutoEmbed,
      invalidateCache: vi.fn(),
    });

    await plugin.requestIndexRun({ kind: "papers", keys: ["K_DONE"] });
    await new Promise((r) => setTimeout(r, 20));

    expect(modalSpy).not.toHaveBeenCalled();
    expect(plugin._ocrRunning).toBe(false);
    expect(daemonSubmitJob).toHaveBeenCalledWith("embed", {
      argv: ["embed", "build", "--keys", "K_DONE"],
      priorityKey: "K_DONE",
    });
    expect(daemonTriggerAutoEmbed).not.toHaveBeenCalled();
    expect(plugin._daemonJobs.has("job_embed_1")).toBe(true);
    modalSpy.mockRestore();
  });

  it("FloatingOrb advances percentage ring using task.progressPct even when single-paper current=0, total=1", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const orb = new PaperForgeFloatingOrb({
      container: host,
      isZh: () => true,
    });
    orb.update({
      tasks: [
        {
          kind: "ocr",
          label: "全文解析",
          current: 0,
          total: 1,
          progressPct: 58,
          phase: "ocr:L1_provider",
          key: "K_SINGLE",
        },
      ],
    });
    const pctEl = host.querySelector<HTMLElement>(".pf-orb-pct");
    expect(pctEl?.textContent).toBe("58%");
    expect(pctEl?.classList.contains("is-visible")).toBe(true);
    orb.destroy();
    host.remove();
  });

  it("FloatingOrb popover counts derive from live _baseSnapshotCache SSOT (never stale 0/943 or bogus 973 indexed)", async () => {
    const main = await import("../src/main");
    const PaperForgePlugin = (main as unknown as { default: any }).default;
    const plugin = Object.create(PaperForgePlugin.prototype);
    plugin._daemonJobs = new Map();
    plugin._daemonNotices = [];
    plugin._ocrRunning = false;
    plugin._ocrAutoUpgradeInFlight = false;
    plugin._ocrProgress = { current: 0, total: 0, key: "" };
    plugin.getActiveBackgroundTasks = () => [];
    plugin.settings = {
      vector_db_provider_type: "openai_sdk",
      local_embedding_enabled: false,
      capabilityState: {
        ocr: {
          pipeline_version_summary: { on_current: 0, total: 943 },
        },
        memory: {
          details: {
            build_state: { status: "completed", current: 973, total: 973 },
          },
        },
      },
    };
    plugin._baseSnapshotCache = {
      rows: {
        P1: {
          zotero_key: "P1",
          has_pdf: true,
          ocr_status: "done",
          valid_vector_count: 12,
          index_status: "indexed",
        },
        P2: {
          zotero_key: "P2",
          has_pdf: true,
          ocr_status: "done",
          valid_vector_count: 0,
          index_status: "indexed_text_only",
        },
        P3: {
          zotero_key: "P3",
          has_pdf: false,
          ocr_status: "pending",
          valid_vector_count: 0,
          index_status: "no_pdf",
        },
      },
    };
    const props = plugin._buildActivityPopoverProps();
    expect(props.ocrStatusText).toContain("2/2");
    expect(props.ocrStatusText).toContain("1");
    expect(props.embedStatusText).toContain("1/2");
  });

  it("no-PDF right-click context menu offers Fetch PDF and hides Run OCR; PDF row offers Run OCR", async () => {
    const { openUnifiedPaperContextMenu } =
      await import("../src/views/paper-interactions");
    const { t } = await import("../src/i18n");
    const obsidian = await import("obsidian");
    const items: string[] = [];
    const prevCreateDiv = (globalThis as Record<string, unknown>).createDiv;
    (globalThis as Record<string, unknown>).createDiv = () =>
      document.createElement("div");
    const addItemSpy = vi
      .spyOn(obsidian.Menu.prototype, "addItem")
      .mockImplementation(function (this: unknown, cb: (item: any) => void) {
        cb({
          setTitle: (s: string) => items.push(s),
          setIcon: () => {},
          onClick: () => {},
        });
        return this as any;
      });
    const showSpy = vi
      .spyOn(obsidian.Menu.prototype, "showAtMouseEvent")
      .mockImplementation(() => undefined as any);
    try {
      const ev = new MouseEvent("contextmenu");
      openUnifiedPaperContextMenu(ev, {
        key: "NOPDF1",
        hasPdf: false,
        notePath: "Resources/Literature/NOPDF1.md",
        onOpenNote: () => {},
        onRunOcr: () => {},
        onFetchPdf: () => {},
      });
      expect(items.some((s) => /抓取原文 PDF|Fetch PDF/.test(s))).toBe(true);
      expect(items.includes(t("base_run_selected_ocr"))).toBe(false);

      items.length = 0;
      openUnifiedPaperContextMenu(ev, {
        key: "HASPDF1",
        hasPdf: true,
        notePath: "Resources/Literature/HASPDF1.md",
        onOpenNote: () => {},
        onRunOcr: () => {},
        onFetchPdf: () => {},
      });
      expect(items.some((s) => /抓取原文 PDF|Fetch PDF/.test(s))).toBe(false);
      expect(items.includes(t("base_run_selected_ocr"))).toBe(true);
    } finally {
      addItemSpy.mockRestore();
      showSpy.mockRestore();
      if (prevCreateDiv === undefined) {
        delete (globalThis as Record<string, unknown>).createDiv;
      } else {
        (globalThis as Record<string, unknown>).createDiv = prevCreateDiv;
      }
    }
  });
});
