import { describe, it, expect, vi } from "vitest";
import { renderActivityPopover } from "../src/views/activity-popover";

describe("Unified Background Activity Center (renderActivityPopover)", () => {
  it("renders idle state with 3 core service queues and all 4 quick-jump footer buttons", () => {
    const host = document.createElement("div");
    const onSyncNow = vi.fn();
    const onOpenCompanion = vi.fn();
    const onOpenHub = vi.fn();
    const onOpenSettings = vi.fn();

    renderActivityPopover(host, {
      isZh: true,
      paperCount: 972,
      tasks: [],
      syncErrorMessage: null,
      ocrIncompleteCount: 0,
      embedPaused: false,
      feed: [],
      onPauseAll: vi.fn(),
      onPauseEmbed: vi.fn(),
      onResumeEmbed: vi.fn(),
      onPauseOcr: vi.fn(),
      onRepairOcr: vi.fn(),
      onSyncNow,
      onClearFeed: vi.fn(),
      onOpenCompanion,
      onOpenHub,
      onOpenSettings,
    });

    expect(host.textContent).toContain("运行正常");
    expect(host.textContent).toContain("Zotero 同步");
    expect(host.textContent).toContain("已同步 972 篇");
    expect(host.textContent).toContain("OCR 解析");
    expect(host.textContent).toContain("语义向量");

    (
      host.querySelector(
        '[data-pf-testid="pf-status-sync"]'
      ) as HTMLButtonElement
    ).click();
    (
      host.querySelector(
        '[data-pf-testid="pf-status-companion"]'
      ) as HTMLButtonElement
    ).click();
    (
      host.querySelector(
        '[data-pf-testid="pf-status-hub"]'
      ) as HTMLButtonElement
    ).click();
    (
      host.querySelector(
        '[data-pf-testid="pf-status-settings"]'
      ) as HTMLButtonElement
    ).click();

    expect(onSyncNow).toHaveBeenCalledTimes(1);
    expect(onOpenCompanion).toHaveBeenCalledTimes(1);
    expect(onOpenHub).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("renders active multi-service progress bars, Pause All, inline Pause Embed, and OCR local repair", () => {
    const host = document.createElement("div");
    const onPauseAll = vi.fn();
    const onPauseEmbed = vi.fn();
    const onRepairOcr = vi.fn();

    renderActivityPopover(host, {
      isZh: true,
      paperCount: 972,
      tasks: [
        {
          kind: "embed",
          label: "构建向量索引",
          phase: "向量索引",
          current: 184,
          total: 952,
          startedAt: Date.now() - 12000,
        },
      ],
      syncErrorMessage: null,
      ocrIncompleteCount: 1,
      embedPaused: false,
      feed: [],
      onPauseAll,
      onPauseEmbed,
      onResumeEmbed: vi.fn(),
      onPauseOcr: vi.fn(),
      onRepairOcr,
      onSyncNow: vi.fn(),
      onClearFeed: vi.fn(),
      onOpenCompanion: vi.fn(),
      onOpenHub: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    expect(host.textContent).toContain("后台处理中");
    const fill = host.querySelector(".pf-act-progress-fill") as HTMLElement;
    expect(fill).not.toBeNull();
    expect(fill.style.width).toBe("19%");

    (
      host.querySelector(
        '[data-pf-testid="pf-status-pause-all"]'
      ) as HTMLButtonElement
    ).click();
    (
      host.querySelector(
        '[data-pf-testid="pf-status-pause-embed"]'
      ) as HTMLButtonElement
    ).click();
    (
      host.querySelector(
        '[data-pf-testid="pf-status-ocr-repair"]'
      ) as HTMLButtonElement
    ).click();

    expect(onPauseAll).toHaveBeenCalledTimes(1);
    expect(onPauseEmbed).toHaveBeenCalledTimes(1);
    expect(onRepairOcr).toHaveBeenCalledTimes(1);
  });

  it("supports Resume Embed when paused and filters mixed info/alert activity feed", () => {
    const host = document.createElement("div");
    const onResumeEmbed = vi.fn();
    const onFeedFilterChange = vi.fn();
    const onClearFeed = vi.fn();

    renderActivityPopover(host, {
      isZh: true,
      paperCount: 972,
      tasks: [],
      syncErrorMessage: null,
      ocrIncompleteCount: 0,
      embedPaused: true,
      feed: [
        {
          id: "1",
          level: "info",
          message: "已自动补全 1 篇中断产物",
          at: Date.now() - 5000,
        },
        {
          id: "2",
          level: "error",
          message: "某篇 PDF 损坏无法解析",
          at: Date.now() - 2000,
        },
      ],
      feedFilter: "alerts",
      onFeedFilterChange,
      onPauseAll: vi.fn(),
      onPauseEmbed: vi.fn(),
      onResumeEmbed,
      onPauseOcr: vi.fn(),
      onRepairOcr: vi.fn(),
      onSyncNow: vi.fn(),
      onClearFeed,
      onOpenCompanion: vi.fn(),
      onOpenHub: vi.fn(),
      onOpenSettings: vi.fn(),
    });

    expect(host.textContent).toContain("已暂停");
    expect(host.textContent).toContain("某篇 PDF 损坏无法解析");
    expect(host.textContent).not.toContain("已自动补全 1 篇中断产物");

    (
      host.querySelector(
        '[data-pf-testid="pf-status-resume-embed"]'
      ) as HTMLButtonElement
    ).click();
    (
      host.querySelector(
        '[data-pf-testid="pf-status-filter-all"]'
      ) as HTMLButtonElement
    ).click();
    (
      host.querySelector(
        '[data-pf-testid="pf-status-clear-notices"]'
      ) as HTMLButtonElement
    ).click();

    expect(onResumeEmbed).toHaveBeenCalledTimes(1);
    expect(onFeedFilterChange).toHaveBeenCalledWith("all");
    expect(onClearFeed).toHaveBeenCalledTimes(1);
  });
});
