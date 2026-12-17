/**
 * @vitest-environment jsdom
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("obsidian", () => {
  class Modal {
    app: unknown;
    modalEl: HTMLElement = document.createElement("div");
    contentEl: HTMLElement = document.createElement("div");
    constructor(app: unknown) {
      this.app = app;
      this.modalEl.className = "modal";
      this.modalEl.appendChild(this.contentEl);
    }
    open() {
      this.onOpen();
    }
    close() {
      this.onClose();
    }
    onOpen() {}
    onClose() {}
  }
  class Component {
    load() {}
    unload() {}
  }
  return {
    App: class {},
    Modal,
    Notice: vi.fn(),
    Component,
    MarkdownRenderer: { render: vi.fn() },
    PluginSettingTab: class {
      app: unknown;
      plugin: unknown;
      containerEl: HTMLElement = document.createElement("div");
      constructor(app: unknown, plugin: unknown) {
        this.app = app;
        this.plugin = plugin;
      }
    },
    Setting: class {
      setName() {
        return this;
      }
      setDesc() {
        return this;
      }
      setHeading() {
        return this;
      }
      setClass() {
        return this;
      }
      addToggle() {
        return this;
      }
      addButton() {
        return this;
      }
    },
    setIcon: vi.fn(),
    Platform: {},
  };
});

import { setLanguage } from "../src/i18n";
import { WelcomeModal } from "../src/views/welcome-modal";
import { renderAssetUpgradeCard } from "../src/views/asset-upgrade-card";
import { renderActivityPopover } from "../src/views/activity-popover";
import { OcrPaperDiagnosticModal } from "../src/views/ocr-diagnostic-modal";
import { VersionRestoreModal } from "../src/views/version-restore-modal";
import { mountStorageExplorer } from "../src/views/storage-explorer";

function attachDomHelpers(): void {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  if (!proto.empty) {
    proto.empty = function (this: HTMLElement) {
      this.innerHTML = "";
    };
  }
  if (!proto.addClass) {
    proto.addClass = function (this: HTMLElement, ...cls: string[]) {
      for (const c of cls) {
        for (const p of String(c).split(/\s+/).filter(Boolean)) {
          this.classList.add(p);
        }
      }
    };
  }
  if (!proto.setAttr) {
    proto.setAttr = function (this: HTMLElement, k: string, v: string | null) {
      if (v === null) this.removeAttribute(k);
      else this.setAttribute(k, v);
    };
  }
  if (!proto.setText) {
    proto.setText = function (this: HTMLElement, txt: string) {
      this.textContent = txt;
    };
  }
  if (!proto.createDiv) {
    proto.createDiv = function (
      this: HTMLElement,
      opts?:
        | string
        | { cls?: string; text?: string; attr?: Record<string, string> }
    ) {
      return (this as unknown as { createEl: Function }).createEl("div", opts);
    };
  }
  if (!proto.createSpan) {
    proto.createSpan = function (
      this: HTMLElement,
      opts?:
        | string
        | { cls?: string; text?: string; attr?: Record<string, string> }
    ) {
      return (this as unknown as { createEl: Function }).createEl("span", opts);
    };
  }
  if (!proto.createEl) {
    proto.createEl = function (
      this: HTMLElement,
      tag: string,
      opts?:
        | string
        | {
            cls?: string;
            text?: string;
            type?: string;
            placeholder?: string;
            attr?: Record<string, string>;
          }
    ) {
      const el = document.createElement(tag);
      if (typeof opts === "string") {
        el.className = opts;
      } else if (opts) {
        if (opts.cls) el.className = opts.cls;
        if (opts.text !== undefined) el.textContent = opts.text;
        if (opts.type && "type" in el)
          (el as HTMLInputElement).type = opts.type;
        if (opts.placeholder && "placeholder" in el)
          (el as HTMLInputElement).placeholder = opts.placeholder;
        if (opts.attr) {
          for (const [k, v] of Object.entries(opts.attr)) {
            el.setAttribute(k, v);
          }
        }
      }
      this.appendChild(el);
      return el;
    };
  }
}

function relativeLuminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

describe("Wave 0+1 CSS Cascade Rescue & WCAG AA", () => {
  const css = fs
    .readFileSync(path.resolve(__dirname, "../styles.css"), "utf-8")
    .replace(/\r\n/g, "\n");

  it("never writes Obsidian host CSS variables on body or :root (no IACVT cycle or theme hijack)", () => {
    const hostVarWrites =
      css.match(
        /^\s*--(background-primary|background-secondary|background-primary-alt|text-normal|text-muted|text-faint|interactive-accent|text-on-accent)\s*:/gm
      ) ?? [];
    expect(hostVarWrites).toEqual([]);
  });

  it("scopes pf-theme-zinc strictly to PaperForge containers", () => {
    expect(css).not.toMatch(/body\.pf-theme-zinc\s*,/);
    expect(css).not.toMatch(/body\.theme-dark\.pf-theme-zinc\s*,/);
    expect(css).toMatch(/body\.pf-theme-zinc\s+:is\(/);
    expect(css).toMatch(/body\.theme-dark\.pf-theme-zinc\s+:is\(/);
  });

  it("eliminates --pf-well-inset box-shadow vs color collision", () => {
    const colorOverrides =
      css.match(/--pf-well-inset:\s*(?:#|var\(--background-primary-alt)/g) ??
      [];
    expect(colorOverrides).toEqual([]);
    expect(css).toContain("--pf-well-bg:");
  });

  it("removes hardcoded purple RGBA overrides in body.pf-theme-obsidian", () => {
    const obsidianIdx = css.indexOf(
      "body.pf-theme-obsidian,\n.pf-scope-obsidian {"
    );
    expect(obsidianIdx).toBeGreaterThan(0);
    const tail = css.slice(obsidianIdx, obsidianIdx + 2400);
    expect(tail).not.toContain("rgba(91, 69, 201");
    expect(tail).not.toContain("rgba(165, 150, 255");
    expect(tail).toContain("color-mix(");
  });

  it("meets WCAG AA (>= 4.5:1) for --pf-text-subtle across Light & Dark presets", () => {
    const pairs: Array<[string, string, string]> = [
      ["AsterLab Light", "#666d7e", "#f5f6f8"],
      ["AsterLab Dark", "#8e96a8", "#1e2027"],
      ["Warm Light", "#6c665d", "#efede8"],
      ["Warm Dark", "#958e84", "#242320"],
      ["Zinc Light", "#62626c", "#f4f4f5"],
      ["Zinc Dark", "#92929d", "#1c1c20"],
    ];
    for (const [label, fg, bg] of pairs) {
      expect(
        contrastRatio(fg, bg),
        `${label} (${fg} on ${bg})`
      ).toBeGreaterThanOrEqual(4.5);
      expect(css).toContain(`--pf-text-subtle: ${fg}`);
    }
  });

  it("keeps Control Center topbar on a single horizontal row on standard desktop width", () => {
    const idx = css.indexOf(".pf-settings-scope .pf-cc-topbar,");
    expect(idx).toBeGreaterThan(0);
    const block = css.slice(idx, idx + 400);
    expect(block).toContain("flex-wrap: nowrap;");
  });

  it("uses last-block obsidian theme token section with color-mix instead of hardcoded purple RGBA", () => {
    const obsidianIdx = css.lastIndexOf(
      "body.pf-theme-obsidian,\n.pf-scope-obsidian {"
    );
    expect(obsidianIdx).toBeGreaterThan(0);
    const tail = css.slice(obsidianIdx, obsidianIdx + 2400);
    expect(tail).not.toContain("rgba(91, 69, 201");
    expect(tail).not.toContain("rgba(165, 150, 255");
    expect(tail).toContain("color-mix(");
  });
});

describe("Wave 0+1 UX Views, Bilingual i18n & Recovery Lists", () => {
  beforeEach(() => {
    attachDomHelpers();
    setLanguage({} as never, "en");
  });

  it("WelcomeModal widens parent .modal and enforces explicit opt-in consent before engine download", () => {
    const onStartSetup = vi.fn();
    const modal = new WelcomeModal({} as never, {
      engineInstalled: false,
      lang: "en",
      onStartSetup,
    });
    modal.open();
    expect(modal.modalEl.classList.contains("pf-welcome-modal")).toBe(true);
    const startBtn = modal.contentEl.querySelector<HTMLButtonElement>(
      '[data-pf-testid="welcome-start-setup"]'
    )!;
    const consentCb = modal.contentEl.querySelector<HTMLInputElement>(
      '[data-pf-testid="welcome-consent-checkbox"]'
    )!;
    expect(startBtn.disabled).toBe(true);
    consentCb.checked = true;
    consentCb.dispatchEvent(new Event("change"));
    expect(startBtn.disabled).toBe(false);
    startBtn.click();
    expect(onStartSetup).toHaveBeenCalledWith({ consentDownload: true });
  });

  it("AssetUpgradeCard keeps <button> outside <summary> and renders clickable paper titles", () => {
    const host = document.createElement("div");
    const onOpenPaper = vi.fn();
    renderAssetUpgradeCard(host, {
      isRunning: false,
      localRebuildable: 0,
      totalPapers: 10,
      quarantineOpen: true,
      resolvePaperTitle: (k) =>
        k === "K123" ? "Clinical Outcomes of Arthroscopic Repair" : k,
      onOpenPaper,
      onRetryQuarantined: vi.fn(),
      quarantinedItems: [
        {
          zotero_key: "K123",
          error_class: "timeout",
          error_code: "ocr_timeout",
          error_msg: "timed out",
          retry_count: 1,
          remediation_zh: "可重试",
          remediation_en: "Retryable timeout",
        },
      ],
    });
    const summary = host.querySelector("summary");
    expect(summary).toBeTruthy();
    expect(summary?.querySelector("button")).toBeNull();
    const titleBtn = host.querySelector<HTMLButtonElement>(
      ".pf-recovery-title-btn"
    )!;
    expect(titleBtn.textContent).toBe(
      "Clinical Outcomes of Arthroscopic Repair"
    );
    titleBtn.click();
    expect(onOpenPaper).toHaveBeenCalledWith("K123");
  });

  it("ActivityPopover displays clickable paper titles and symmetric OCR Resume in header", () => {
    const host = document.createElement("div");
    const onOpenPaper = vi.fn();
    const onResumeOcr = vi.fn();
    renderActivityPopover(host, {
      isZh: false,
      paperCount: 42,
      tasks: [
        {
          kind: "ocr",
          label: "OCR",
          current: 1,
          total: 3,
          ocrBatch: {
            completed: 1,
            active: 1,
            pending: 1,
            failed: 0,
            items: [
              {
                key: "ABC99",
                title: "Shoulder Instability Trial",
                phase: "remote_running",
              },
            ],
          },
        },
      ],
      syncErrorMessage: null,
      ocrIncompleteCount: 0,
      embedPaused: false,
      ocrPaused: true,
      onResumeOcr,
      feed: [],
      onPauseAll: vi.fn(),
      onPauseEmbed: vi.fn(),
      onResumeEmbed: vi.fn(),
      onPauseOcr: vi.fn(),
      onRepairOcr: vi.fn(),
      onSyncNow: vi.fn(),
      onClearFeed: vi.fn(),
      onOpenCompanion: vi.fn(),
      onOpenHub: vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenPaper,
    });
    const paperBtn = host.querySelector<HTMLButtonElement>(
      ".pf-act-ocr-item-key"
    )!;
    expect(paperBtn.textContent).toBe("Shoulder Instability Trial");
    paperBtn.click();
    expect(onOpenPaper).toHaveBeenCalledWith("ABC99");

    // Symmetric OCR Resume in header when no pausable task is running
    renderActivityPopover(host, {
      isZh: false,
      paperCount: 42,
      tasks: [],
      syncErrorMessage: null,
      ocrIncompleteCount: 0,
      embedPaused: false,
      ocrPaused: true,
      onResumeOcr,
      feed: [],
      onPauseAll: vi.fn(),
      onPauseEmbed: vi.fn(),
      onResumeEmbed: vi.fn(),
      onPauseOcr: vi.fn(),
      onRepairOcr: vi.fn(),
      onSyncNow: vi.fn(),
      onClearFeed: vi.fn(),
      onOpenCompanion: vi.fn(),
      onOpenHub: vi.fn(),
      onOpenSettings: vi.fn(),
    });
    const headResume = host.querySelector<HTMLButtonElement>(
      '[data-pf-testid="pf-status-resume-ocr-head"]'
    );
    expect(headResume).toBeTruthy();
    headResume?.click();
    expect(onResumeOcr).toHaveBeenCalledOnce();
  });

  it("OcrPaperDiagnosticModal localizes copy in zh and never exposes raw recommended_action enum", async () => {
    setLanguage({} as never, "zh");
    const modal = new OcrPaperDiagnosticModal({} as never, {
      paperKey: "P1",
      getClient: () =>
        ({
          queryOcrPapers: async () => [
            {
              key: "P1",
              title: "Tendon Healing Review",
              status: "done",
              health: "outdated",
              pages: 12,
              figures: 4,
              tables: 2,
              can_rebuild: true,
              recommended_action: "upgrade",
            },
          ],
        }) as never,
      onLocalRebuild: vi.fn(),
      onRerunOcr: vi.fn(),
    });
    modal.open();
    await vi.waitFor(() => {
      expect(modal.contentEl.textContent).toContain("Tendon Healing Review");
    });
    expect(modal.contentEl.textContent).toContain("12 页");
    expect(modal.contentEl.textContent).toContain("4 张图");
    expect(modal.contentEl.textContent).not.toContain("12 pages");
    const hintText =
      modal.contentEl.querySelector(".pf-ocr-diag-hint")?.textContent ?? "";
    expect(hintText).not.toBe("upgrade");
    expect(hintText).toContain("零费用");
  });

  it("VersionRestoreModal uses inline confirmation bar instead of stacking a second Modal", async () => {
    const restore = vi.fn().mockResolvedValue({
      label: "v1",
      provenance_persisted: true,
    });
    const modal = new VersionRestoreModal(
      {} as never,
      "K1",
      [
        {
          label: "v2",
          created_at: "2026-01-02T00:00:00Z",
          source: "ocr",
          fulltext_size: 2048,
        },
        {
          label: "v1",
          created_at: "2026-01-01T00:00:00Z",
          source: "rebuild-v3",
          renderer_version: "3.2",
          fulltext_size: 1024,
        },
      ],
      "v2",
      "",
      restore,
      undefined,
      undefined,
      { v2: "New text", v1: "Old text" }
    );
    modal.open();
    const entries =
      modal.contentEl.querySelectorAll<HTMLElement>(".pf-vr-entry");
    entries[1].click();
    expect(modal.contentEl.textContent).not.toContain("renderer v3.2");
    const restoreBtn = modal.contentEl.querySelector<HTMLButtonElement>(
      '[data-pf-testid="version-restore"]'
    )!;
    restoreBtn.click();
    const inlineConfirm = modal.contentEl.querySelector(
      '[data-pf-testid="version-restore-inline-confirm"]'
    );
    expect(inlineConfirm).toBeTruthy();
    const confirmBtn = modal.contentEl.querySelector<HTMLButtonElement>(
      '[data-pf-testid="version-restore-confirm"]'
    )!;
    confirmBtn.click();
    await vi.waitFor(() => {
      expect(restore).toHaveBeenCalledWith("v1");
    });
  });

  it("StorageExplorer renders 100% English with zero CJK leaks in EN mode and clickable paper titles", async () => {
    setLanguage({} as never, "en");
    const host = document.createElement("div");
    const onOpenPaper = vi.fn();
    const handle = mountStorageExplorer(host, {
      app: {
        vault: { adapter: { basePath: "/vault" } },
        workspace: { on: vi.fn(), offref: vi.fn() },
      } as never,
      api: {
        storageReport: vi.fn().mockResolvedValue({
          engine_dir: "/vault/.paperforge",
          total_bytes: 1024 * 1024 * 50,
          disk_free_bytes: 1024 * 1024 * 500,
          disk_total_bytes: 1024 * 1024 * 1000,
          components: [
            {
              id: "ocr_pages",
              kind: "cache",
              bytes: 1024 * 1024 * 20,
              files: 10,
              pct: 40,
            },
            {
              id: "ocr_raw",
              kind: "permanent",
              bytes: 1024 * 1024 * 30,
              files: 10,
              pct: 60,
            },
          ],
          page_cache: {
            png_valid_header: { pages: 10, bytes: 1024 * 1024 * 20 },
            png_damaged_header: { pages: 0, bytes: 0 },
            provider_or_other: { pages: 0, bytes: 0 },
          },
          database: {
            size_bytes: 1024 * 1024 * 30,
            reclaimable_bytes: 1024 * 1024 * 15,
            pct_reclaimable: 50,
          },
          backups_cleanup: {
            eligible: true,
            item_count: 2,
            total_bytes: 1024 * 1024 * 5,
          },
          papers: {
            total: 5,
            states: {
              searchable: { count: 4, keys: [] },
              never_ocr: { count: 1, keys: ["P_ENG_1"] },
            },
          },
          trash: { count: 0, total_bytes: 0, groups: [] },
        }),
      },
      resolvePaperTitle: (k) =>
        k === "P_ENG_1" ? "Randomized Trial of ACL Reconstruction" : k,
      onOpenPaper,
      onRunOcrForKeys: vi.fn(),
    });
    await vi.waitFor(() => {
      expect(host.textContent).toContain("Library & Search Data");
    });
    expect(host.textContent).toContain("Clean page cache");
    expect(host.textContent).toContain("Optimize search database");
    expect(host.textContent).toContain("Clean historical backups");
    expect(host.textContent).not.toMatch(/[\u4e00-\u9fff]/);

    const pill = host.querySelector<HTMLButtonElement>(
      'button[data-pf-paper-state="never_ocr"]'
    )!;
    pill.click();
    const titleBtn = host.querySelector<HTMLButtonElement>(
      ".pf-recovery-title-btn"
    )!;
    expect(titleBtn.textContent).toBe("Randomized Trial of ACL Reconstruction");
    titleBtn.click();
    expect(onOpenPaper).toHaveBeenCalledWith("P_ENG_1");
    handle.destroy();
  });
});
