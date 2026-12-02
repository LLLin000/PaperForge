import "obsidian-test-mocks/jest-setup";
import { describe, it, expect, beforeAll, vi } from "vitest";
import { renderAssetUpgradeCard } from "../src/views/asset-upgrade-card";
import { setLanguage, t } from "../src/i18n";

beforeAll(() => {
  const win = globalThis.document?.defaultView;
  const proto = win?.HTMLElement?.prototype as unknown as Record<
    string,
    unknown
  >;
  if (!proto) return;
  const polyfill = (key: string, fn: unknown) => {
    if (!(key in proto)) proto[key] = fn;
  };
  polyfill("empty", function (this: HTMLElement) {
    this.innerHTML = "";
  });
  polyfill(
    "createDiv",
    function (this: HTMLElement, opts?: Record<string, unknown>) {
      return (
        this as unknown as {
          createEl: (t: string, o?: Record<string, unknown>) => HTMLElement;
        }
      ).createEl("div", opts);
    }
  );
  polyfill(
    "createSpan",
    function (this: HTMLElement, opts?: Record<string, unknown>) {
      return (
        this as unknown as {
          createEl: (t: string, o?: Record<string, unknown>) => HTMLElement;
        }
      ).createEl("span", opts);
    }
  );
});

describe("DS-4 Local Asset Upgrade Card", () => {
  it("renders nothing when not running and no papers need upgrade", () => {
    setLanguage("zh");
    const root = document.createElement("div");
    const card = renderAssetUpgradeCard(root, {
      isRunning: false,
      localRebuildable: 0,
      totalPapers: 972,
    });
    expect(card).toBeNull();
    expect(root.querySelector(".pf-asset-upgrade-card")).toBeNull();
  });

  it("renders idle upgrade card with 3 guarantees and start callback", () => {
    setLanguage("zh");
    const root = document.createElement("div");
    const onStartUpgrade = vi.fn();

    renderAssetUpgradeCard(root, {
      isRunning: false,
      localRebuildable: 952,
      totalPapers: 972,
      pipelineVersion: "2.1.0",
      onStartUpgrade,
    });

    expect(root.textContent).toContain("952 / 972");
    expect(root.textContent).toContain(t("ocr_local_upgrade_pill_free"));
    expect(root.textContent).toContain(t("ocr_local_upgrade_pill_resume"));
    expect(root.textContent).toContain(t("ocr_local_upgrade_pill_reuse"));

    const btn = root.querySelector(
      ".pf-asset-upgrade-actions button"
    ) as HTMLButtonElement;
    expect(btn).not.toBeNull();
    btn.click();
    expect(onStartUpgrade).toHaveBeenCalledTimes(1);
  });

  it("renders running state with progress bar and stop callback", () => {
    setLanguage("zh");
    const root = document.createElement("div");
    const onStop = vi.fn();

    renderAssetUpgradeCard(root, {
      isRunning: true,
      localRebuildable: 952,
      totalPapers: 972,
      progress: { current: 318, total: 952, key: "LIN2024" },
      canStop: true,
      onStop,
    });

    expect(root.textContent).toContain("318/952");
    expect(root.textContent).toContain("LIN2024");
    expect(root.textContent).toContain("33%");

    const stopBtn = root.querySelector(
      ".pf-asset-upgrade-actions button"
    ) as HTMLButtonElement;
    expect(stopBtn).not.toBeNull();
    stopBtn.click();
    expect(onStop).toHaveBeenCalledTimes(1);
  });
});
