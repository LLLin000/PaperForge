/**
 * @vitest-environment jsdom
 */
import * as fs from "fs";
import * as path from "path";
import { describe, expect, it, vi } from "vitest";
import { isPaperMissingPdf } from "../src/constants";
import { PaperForgeFloatingOrb } from "../src/views/floating-orb";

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
});
