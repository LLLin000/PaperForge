/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("obsidian", () => {
  class Modal {
    app: unknown;
    modalEl = document.createElement("div");
    contentEl = document.createElement("div");
    constructor(app: unknown) {
      this.app = app;
    }
    open() {
      (this as unknown as { onOpen?: () => void }).onOpen?.();
    }
    close() {
      (this as unknown as { onClose?: () => void }).onClose?.();
    }
  }
  class PluginSettingTab {
    app: unknown;
    plugin: unknown;
    containerEl = document.createElement("div");
    constructor(app: unknown, plugin: unknown) {
      this.app = app;
      this.plugin = plugin;
    }
  }
  class Component {}
  return {
    App: class {},
    Modal,
    Plugin: class {},
    PluginSettingTab,
    Component,
    Setting: class {},
    Notice: vi.fn(),
    Platform: {},
    setIcon: () => {},
    setTooltip: () => {},
    requestUrl: vi.fn(),
    MarkdownRenderer: { renderMarkdown: vi.fn() },
  };
});

function installDomHelpers(): void {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  if (!proto.empty) {
    proto.empty = function (this: HTMLElement) {
      this.innerHTML = "";
    };
  }
  if (!proto.addClass) {
    proto.addClass = function (this: HTMLElement, ...cls: string[]) {
      this.classList.add(...cls);
    };
  }
  if (!proto.createEl) {
    proto.createEl = function (
      this: HTMLElement,
      tag: string,
      opts?: {
        cls?: string;
        text?: string;
        type?: string;
        attr?: Record<string, string>;
      }
    ) {
      const el = document.createElement(tag);
      if (opts?.cls) el.className = opts.cls;
      if (opts?.text !== undefined) el.textContent = opts.text;
      if (opts?.type && "type" in el) {
        (el as HTMLInputElement).type = opts.type;
      }
      if (opts?.attr) {
        for (const [k, v] of Object.entries(opts.attr)) {
          el.setAttribute(k, v);
        }
      }
      this.appendChild(el);
      return el;
    };
  }
  if (!proto.createDiv) {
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
}

import releaseNotesJson from "../src/release-notes.json";
import {
  classifyUpgradeTier,
  compareBaseSemver,
  expectedTierForVersion,
  parseBaseSemver,
  resolveReleaseNotesPlan,
  shouldAutoPopupReleaseNotes,
  type ReleaseNoteEntry,
} from "../src/services/release-notes";
import { WhatsNewModal } from "../src/views/whats-new-modal";

const SAMPLE_ENTRIES: ReleaseNoteEntry[] = [
  {
    version: "2.2.1",
    date: "2027-02-10",
    tier: "patch",
    title: "修复导出细节",
    items: ["修复 PDF 导出时页眉边距偏差。"],
  },
  {
    version: "2.2.0",
    date: "2027-02-01",
    tier: "minor",
    title: "全新双语卡片与批量审阅",
    highlights: [
      {
        title: "沉浸式文献中心",
        desc: "更快的分组过滤与项目切换。",
        image: "hub",
        actionLabel: "前往概览",
        actionTab: "overview",
      },
      {
        title: "双语并排精读",
        desc: "新增同步滚动锁定。",
        image: "reader",
      },
    ],
  },
  {
    version: "2.1.14",
    date: "2027-01-02",
    tier: "patch",
    title: "性能提速与体检引擎",
    items: ["全面体检引擎上线。", "新增一键脱敏反馈。"],
    recommended_actions: ["无需额外操作。"],
  },
];

describe("SemVer release-notes contract & Scheme A gating", () => {
  beforeEach(() => {
    installDomHelpers();
  });

  it("parses and compares base X.Y.Z across prerelease suffixes", () => {
    expect(parseBaseSemver("v2.1.14-beta.12")?.base).toBe("2.1.14");
    expect(parseBaseSemver("2.0.0rc6")?.base).toBe("2.0.0");
    expect(compareBaseSemver("2.1.14-beta.11", "2.1.14-beta.12")).toBe(0);
    expect(compareBaseSemver("2.1.11", "2.1.14")).toBe(-1);
    expect(compareBaseSemver("2.2.0", "2.1.99")).toBe(1);
    expect(expectedTierForVersion("3.0.0")).toBe("major");
    expect(expectedTierForVersion("2.2.0")).toBe("minor");
    expect(expectedTierForVersion("2.1.14")).toBe("patch");
  });

  it("enforces Scheme A: only X (major) and Y (minor) upgrades auto-popup", () => {
    expect(classifyUpgradeTier("", "1.0.0")).toBeNull();
    expect(shouldAutoPopupReleaseNotes("", "1.0.0")).toBe(false);

    expect(classifyUpgradeTier("2.1.14-beta.11", "2.1.14-beta.12")).toBeNull();
    expect(
      shouldAutoPopupReleaseNotes("2.1.14-beta.11", "2.1.14-beta.12")
    ).toBe(false);

    expect(classifyUpgradeTier("2.1.11", "2.1.14")).toBe("patch");
    expect(shouldAutoPopupReleaseNotes("2.1.11", "2.1.14")).toBe(false);

    expect(classifyUpgradeTier("2.1.14", "2.2.0")).toBe("minor");
    expect(shouldAutoPopupReleaseNotes("2.1.14", "2.2.0")).toBe(true);

    expect(classifyUpgradeTier("2.2.0", "3.0.0")).toBe("major");
    expect(shouldAutoPopupReleaseNotes("2.2.0", "3.0.0")).toBe(true);

    // Downgrade never pops
    expect(classifyUpgradeTier("2.1.14", "1.0.0")).toBeNull();
    expect(shouldAutoPopupReleaseNotes("2.1.14", "1.0.0")).toBe(false);

    // Cross-version jump (2.1.11 -> 2.2.1) resolves as minor + bundles patch 2.2.1
    const jumpPlan = resolveReleaseNotesPlan("2.1.11", "2.2.1", SAMPLE_ENTRIES);
    expect(jumpPlan.upgradeTier).toBe("minor");
    expect(jumpPlan.autoPopup).toBe(true);
    expect(jumpPlan.displayMode).toBe("illustrated");
    expect(jumpPlan.primaryEntry?.version).toBe("2.2.0");
    expect(jumpPlan.bundledPatchEntries.map((e) => e.version)).toEqual([
      "2.2.1",
      "2.1.14",
    ]);
  });

  it("repo release-notes.json conforms cleanly to the X.Y.Z contract", () => {
    const entries = (releaseNotesJson as { versions: ReleaseNoteEntry[] })
      .versions;
    expect(entries.length).toBeGreaterThanOrEqual(1);
    for (const entry of entries) {
      expect(entry.tier).toBe(expectedTierForVersion(entry.version));
      if (entry.tier === "major" || entry.tier === "minor") {
        expect((entry.highlights ?? []).length).toBeGreaterThanOrEqual(2);
      } else {
        const count =
          (entry.items?.length ?? 0) +
          (entry.new_features?.length ?? 0) +
          (entry.fixes?.length ?? 0);
        expect(count).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it("WhatsNewModal renders compact patch list without large images and exposes guide link", () => {
    const onOpenQuickGuide = vi.fn();
    const onAcknowledge = vi.fn();
    const plan = resolveReleaseNotesPlan("2.1.13", "2.1.14", SAMPLE_ENTRIES);
    const modal = new WhatsNewModal({} as never, {
      plan,
      onOpenQuickGuide,
      onAcknowledge,
    });
    modal.open();

    expect(modal.contentEl.getAttribute("data-pf-whatsnew-mode")).toBe(
      "compact"
    );
    expect(modal.contentEl.getAttribute("data-pf-whatsnew-tier")).toBe("patch");
    expect(modal.contentEl.querySelector("img")).toBeNull();
    const items = Array.from(
      modal.contentEl.querySelectorAll(
        '[data-pf-testid="whats-new-compact-list"] li'
      )
    ).map((li) => li.textContent);
    expect(items).toEqual(["全面体检引擎上线。", "新增一键脱敏反馈。"]);

    modal.contentEl
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="whats-new-open-guide"]'
      )!
      .click();
    expect(onOpenQuickGuide).toHaveBeenCalledTimes(1);
    expect(onAcknowledge).toHaveBeenCalledTimes(1);
  });

  it("WhatsNewModal renders illustrated minor/major tour with WebP stage, inline action & bundled patches", () => {
    const onAction = vi.fn();
    const onAcknowledge = vi.fn();
    const plan = resolveReleaseNotesPlan("2.1.11", "2.2.1", SAMPLE_ENTRIES);
    const modal = new WhatsNewModal({} as never, {
      plan,
      onAction,
      onAcknowledge,
    });
    modal.open();

    expect(modal.contentEl.getAttribute("data-pf-whatsnew-mode")).toBe(
      "illustrated"
    );
    expect(modal.contentEl.getAttribute("data-pf-whatsnew-tier")).toBe("minor");
    const img =
      modal.contentEl.querySelector<HTMLImageElement>("img.pf-guide-img");
    expect(img).toBeTruthy();
    expect(img!.getAttribute("src")).toMatch(/^data:image\/webp;base64,/);

    // Step rail tracks illustrated highlights
    expect(
      modal.contentEl.querySelector(
        '[data-pf-testid="whats-new-step-indicator"]'
      )?.textContent
    ).toBe("1 / 2");
    expect(
      modal.contentEl.querySelectorAll(".pf-step-rail .pf-step-dot").length
    ).toBe(2);
    modal.contentEl
      .querySelector<HTMLButtonElement>('[data-pf-whatsnew-tab-btn="1"]')!
      .click();
    expect(
      modal.contentEl.querySelector(
        '[data-pf-testid="whats-new-step-indicator"]'
      )?.textContent
    ).toBe("2 / 2");
    expect(
      modal.contentEl.querySelectorAll(".pf-step-rail .pf-step-dot.is-done")
        .length
    ).toBe(1);
    modal.contentEl
      .querySelector<HTMLButtonElement>('[data-pf-whatsnew-tab-btn="0"]')!
      .click();

    // Bundled patch entries rendered inside collapsible <details>
    const details = modal.contentEl.querySelector(
      '[data-pf-testid="whats-new-bundled-patches"]'
    );
    expect(details?.textContent).toContain("2.2.1");
    expect(details?.textContent).toContain("2.1.14");

    // Inline action closes modal and triggers target tab
    modal.contentEl
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="whats-new-action-0"]'
      )!
      .click();
    expect(onAction).toHaveBeenCalledWith("overview");
    expect(onAcknowledge).toHaveBeenCalledTimes(1);
  });
});
