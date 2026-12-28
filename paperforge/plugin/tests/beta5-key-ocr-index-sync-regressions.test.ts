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
    expect(daemonSubmitJob).toHaveBeenCalledWith("embed", {
      argv: ["build", "--keys", "K_DONE"],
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
});
