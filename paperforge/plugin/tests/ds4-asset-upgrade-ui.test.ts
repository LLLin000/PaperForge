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

  it("renders Rust upgrade rule summary pills in both idle and running states", () => {
    setLanguage("zh");
    const idleRoot = document.createElement("div");
    renderAssetUpgradeCard(idleRoot, {
      isRunning: false,
      localRebuildable: 729,
      totalPapers: 971,
      pipelineVersion: "0.1.1",
      ruleDetails: [
        {
          id: "table_assoc_v2_page_aware_family",
          summary_zh: "跨页多表关联与表格族匹配修复",
          count: 478,
        },
        {
          id: "figure_assoc_v2_roman_numeral",
          summary_zh: "罗马数字图注与缺失图表关联修复",
          count: 524,
        },
      ],
    });
    expect(idleRoot.textContent).toContain("跨页多表关联与表格族匹配修复");
    expect(idleRoot.textContent).toContain("478");
    expect(idleRoot.textContent).toContain("罗马数字图注与缺失图表关联修复");
    expect(idleRoot.textContent).toContain("524");

    const runRoot = document.createElement("div");
    renderAssetUpgradeCard(runRoot, {
      isRunning: true,
      localRebuildable: 729,
      totalPapers: 971,
      progress: { current: 50, total: 729, key: "D3QUAEJW" },
      ruleDetails: [
        {
          id: "table_assoc_v2_page_aware_family",
          summary_zh: "跨页多表关联与表格族匹配修复",
          count: 478,
        },
      ],
    });
    expect(runRoot.textContent).toContain("50/729 — D3QUAEJW");
    expect(runRoot.textContent).toContain("跨页多表关联与表格族匹配修复");
    expect(runRoot.textContent).toContain("478");
  });

  it("renders quarantined papers drawer and triggers retry callback without blocking", () => {
    setLanguage("zh");
    const root = document.createElement("div");
    const onRetry = vi.fn();
    renderAssetUpgradeCard(root, {
      isRunning: false,
      localRebuildable: 0,
      totalPapers: 971,
      quarantinedItems: [
        {
          zotero_key: "5PQ7DI4W",
          error_class: "permanent",
          error_code: "layout_err",
          error_msg: "ValueError: empty bbox",
          retry_count: 1,
          remediation_zh: "该文献版式触发结构重建异常，已隔离以免阻塞队列。",
          remediation_en: "Quarantined layout error.",
        },
      ],
      needsReOcrCount: 2,
      onRetryQuarantined: onRetry,
    });
    const drawer = root.querySelector(
      '[data-pf-testid="ocr-quarantine-details"]'
    );
    expect(drawer).not.toBeNull();
    expect(root.textContent).toContain("5PQ7DI4W");
    expect(root.textContent).toContain("ValueError: empty bbox");

    const retryBtn = root.querySelector(
      '[data-pf-testid="ocr-quarantine-retry-all"]'
    ) as HTMLButtonElement;
    expect(retryBtn).not.toBeNull();
    retryBtn.click();
    expect(onRetry).toHaveBeenCalledWith(["5PQ7DI4W"]);
  });

  it("lists re-OCR papers with reasons and triggers the re-OCR callback", () => {
    setLanguage({} as never, "zh");
    const root = document.createElement("div");
    const onReOcr = vi.fn();
    renderAssetUpgradeCard(root, {
      isRunning: false,
      localRebuildable: 0,
      totalPapers: 972,
      needsReOcrCount: 19,
      needsReOcrItems: [
        { zotero_key: "6DE9NJNU", reason_code: "tier0_missing" },
        { zotero_key: "FTEQKYS9", reason_code: "source_missing" },
      ],
      onReOcrNeeds: onReOcr,
    });
    expect(root.textContent).toContain("19 篇需重新解析 OCR");
    expect(root.textContent).toContain("6DE9NJNU");
    expect(root.textContent).toContain("原始 OCR 结果缺失");
    expect(root.textContent).toContain("FTEQKYS9");
    expect(root.textContent).toContain("缺少 PDF 来源");
    const btn = root.querySelector(
      '[data-pf-testid="ocr-reocr-btn"]'
    ) as HTMLButtonElement;
    expect(btn).not.toBeNull();
    btn.click();
    expect(onReOcr).toHaveBeenCalledWith(["6DE9NJNU", "FTEQKYS9"]);
  });

  it("shows and executes the exact upgradeKeys list, not the legacy count", () => {
    setLanguage("zh");
    const root = document.createElement("div");
    const onStartUpgrade = vi.fn();
    renderAssetUpgradeCard(root, {
      isRunning: false,
      localRebuildable: 952,
      upgradeKeys: ["AAA", "BBB"],
      totalPapers: 972,
      onStartUpgrade,
    });
    expect(root.textContent).toContain("2 / 972");
    expect(root.textContent).not.toContain("952");
    const btn = root.querySelector(
      ".pf-asset-upgrade-actions button"
    ) as HTMLButtonElement;
    btn.click();
    expect(onStartUpgrade).toHaveBeenCalledWith(["AAA", "BBB"]);
  });

  it("renders nothing upgradeable when upgradeKeys is an empty exact list", () => {
    setLanguage("zh");
    const root = document.createElement("div");
    const card = renderAssetUpgradeCard(root, {
      isRunning: false,
      localRebuildable: 952,
      upgradeKeys: [],
      totalPapers: 972,
    });
    expect(card).toBeNull();
  });

  it("incomplete plan: only re-detect, no upgrade/re-OCR/retry dispatch", () => {
    setLanguage("zh");
    const root = document.createElement("div");
    const onRedetect = vi.fn();
    const onStartUpgrade = vi.fn();
    const onReOcrNeeds = vi.fn();
    const onRetryQuarantined = vi.fn();
    renderAssetUpgradeCard(root, {
      isRunning: false,
      localRebuildable: 5,
      upgradeKeys: ["AAA"],
      planIncomplete: true,
      totalPapers: 972,
      needsReOcrCount: 1,
      needsReOcrItems: [{ zotero_key: "AAA" }],
      quarantinedItems: [
        {
          zotero_key: "BBB",
          error_class: "x",
          error_code: "",
          error_msg: "",
          retry_count: 1,
          remediation_zh: "r",
          remediation_en: "r",
        },
      ],
      onRedetect,
      onStartUpgrade,
      onReOcrNeeds,
      onRetryQuarantined,
    });
    expect(root.textContent).toContain(t("ocr_plan_incomplete"));
    expect(root.querySelector('[data-pf-testid="ocr-reocr-btn"]')).toBeNull();
    expect(
      root.querySelector('[data-pf-testid="ocr-quarantine-retry-all"]')
    ).toBeNull();
    const redetect = root.querySelector(
      '[data-pf-testid="ocr-plan-redetect"]'
    ) as HTMLButtonElement;
    expect(redetect).not.toBeNull();
    redetect.click();
    expect(onRedetect).toHaveBeenCalledTimes(1);
    expect(onStartUpgrade).not.toHaveBeenCalled();
    expect(onReOcrNeeds).not.toHaveBeenCalled();
    expect(onRetryQuarantined).not.toHaveBeenCalled();
  });
});
