/**
 * @vitest-environment jsdom
 */
import * as fs from "fs";
import * as path from "path";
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
  const Notice = vi.fn();
  return {
    App: class {},
    Modal,
    Plugin: class {},
    PluginSettingTab,
    Component,
    Setting: class {},
    Notice,
    Platform: {},
    setIcon: () => {},
    setTooltip: () => {},
    requestUrl: vi.fn(),
    MarkdownRenderer: { renderMarkdown: vi.fn() },
  };
});

// Polyfill Obsidian DOM helpers used by modals & settings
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
        href?: string;
        value?: string;
        placeholder?: string;
        attr?: Record<string, string>;
      }
    ) {
      const el = document.createElement(tag);
      if (opts?.cls) el.className = opts.cls;
      if (opts?.text !== undefined) el.textContent = opts.text;
      if (opts?.type && "type" in el) {
        (el as HTMLInputElement).type = opts.type;
      }
      if (opts?.href && el instanceof HTMLAnchorElement) {
        el.href = opts.href;
      }
      if (opts?.value !== undefined && "value" in el) {
        (el as HTMLInputElement).value = opts.value;
      }
      if (opts?.placeholder && "placeholder" in el) {
        (el as HTMLInputElement).placeholder = opts.placeholder;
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

import { QuickGuideModal } from "../src/views/quick-guide-modal";
import { QuickKeyModal } from "../src/views/quick-key-modal";
import { FeedbackModal } from "../src/views/feedback-modal";
import { renderWebVpnProofCard } from "../src/settings";
import { runtimeLogger } from "../src/services/runtime-logger";

describe("Zero-Support Release Pack: QuickGuide / QuickKey / Feedback / Proof Card", () => {
  beforeEach(() => {
    installDomHelpers();
    runtimeLogger.clear();
  });

  it("QuickGuideModal renders 5 illustrated slides, inline OCR action, no Fetch push, and zero defensive copy", () => {
    const onComplete = vi.fn();
    const onOpenQuickKey = vi.fn();
    const onOpenSettingsTab = vi.fn();
    const modal = new QuickGuideModal({} as never, {
      version: "2.1.15",
      onComplete,
      onOpenQuickKey,
      onOpenSettingsTab,
    });
    modal.open();

    // Onboarding tour runs once per user (no per-version dismiss checkbox)
    expect(
      modal.contentEl.querySelector(
        '[data-pf-testid="quick-guide-dismiss-version"]'
      )
    ).toBeNull();
    expect(
      modal.contentEl.querySelector(
        '[data-pf-testid="quick-guide-step-indicator"]'
      )?.textContent
    ).toBe("1 / 5");
    expect(
      modal.contentEl.querySelectorAll(".pf-step-rail .pf-step-dot").length
    ).toBe(5);
    expect(
      modal.contentEl.querySelectorAll(".pf-step-rail .pf-step-dot.is-current")
        .length
    ).toBe(1);
    expect(
      modal.contentEl.querySelectorAll(".pf-step-rail .pf-step-dot.is-done")
        .length
    ).toBe(0);
    expect(modal.contentEl.querySelector(".pf-guide-scroll-fade")).toBeNull();

    const tabs = Array.from(
      modal.contentEl.querySelectorAll(".pf-guide-tab")
    ).map((el) => el.textContent?.trim());
    expect(tabs).toEqual([
      "文献中心",
      "精读与翻译",
      "OCR 与检索",
      "AI 助手",
      "常见问题",
    ]);

    // First 4 slides render crisp offline WebP editorial illustrations and never push Fetch setup
    for (const slideId of ["hub", "reader", "ocr", "ai"]) {
      modal.contentEl
        .querySelector<HTMLButtonElement>(
          `[data-pf-guide-tab-btn="${slideId}"]`
        )!
        .click();
      const img =
        modal.contentEl.querySelector<HTMLImageElement>("img.pf-guide-img");
      expect(img).toBeTruthy();
      expect(img!.getAttribute("src")).toMatch(/^data:image\/webp;base64,/);
      const slideText = modal.contentEl.textContent ?? "";
      expect(slideText).not.toContain("前往抓取设置");
      expect(slideText).not.toContain("打开抓取设置");
      for (const banned of [
        "如实说明",
        "客观透明",
        "诚实边界说明",
        "只讲真实能跑通",
        "高清 OCR 重解析",
        "缺 PDF",
        "缺少 PDF",
      ]) {
        expect(slideText).not.toContain(banned);
      }
    }

    // Slide 1 keeps the user inside the tour (no jump-away Zotero button)
    modal.contentEl
      .querySelector<HTMLButtonElement>('[data-pf-guide-tab-btn="hub"]')!
      .click();
    expect(
      modal.contentEl.querySelector(
        '[data-pf-testid="quick-guide-open-zotero-settings"]'
      )
    ).toBeNull();
    expect(modal.contentEl.textContent).toContain("设置 →「Zotero」");

    // Inline OCR key button lives inside the OCR slide body, does NOT close the tour,
    // and live-updates to configured state via onSaved()
    const closeSpy = vi.spyOn(modal, "close");
    modal.contentEl
      .querySelector<HTMLButtonElement>('[data-pf-guide-tab-btn="ocr"]')!
      .click();
    const inlineOcrBtn = modal.contentEl.querySelector<HTMLButtonElement>(
      '.pf-guide-body [data-pf-testid="quick-guide-open-ocr-key"]'
    );
    expect(inlineOcrBtn).toBeTruthy();
    expect(inlineOcrBtn!.textContent).toBe("现在配置 OCR");
    expect(
      modal.contentEl.querySelector(
        '.pf-guide-footer [data-pf-testid="quick-guide-open-ocr-key"]'
      )
    ).toBeNull();
    inlineOcrBtn!.click();
    expect(closeSpy).not.toHaveBeenCalled();
    expect(onOpenQuickKey).toHaveBeenCalledTimes(1);
    const onSavedCb = onOpenQuickKey.mock.calls[0]?.[0] as
      | (() => void)
      | undefined;
    expect(typeof onSavedCb).toBe("function");
    onSavedCb?.();
    expect(inlineOcrBtn!.textContent).toBe("✓ 已配置（更换令牌）");

    // FAQ mentions on-demand fetch and how to reopen the tour
    modal.contentEl
      .querySelector<HTMLButtonElement>('[data-pf-guide-tab-btn="faq"]')!
      .click();
    expect(
      modal.contentEl.querySelector(
        '[data-pf-testid="quick-guide-step-indicator"]'
      )?.textContent
    ).toBe("5 / 5");
    expect(
      modal.contentEl.querySelectorAll(".pf-step-rail .pf-step-dot.is-done")
        .length
    ).toBe(4);
    expect(
      modal.contentEl.querySelector(".pf-guide-body.pf-guide-scroll-fade")
    ).toBeTruthy();
    expect(modal.contentEl.textContent).toContain("文献库体检");
    expect(modal.contentEl.textContent).toContain("离线引擎包");
    expect(modal.contentEl.textContent).toContain("打开使用指南");
    const ackBtn = modal.contentEl.querySelector<HTMLButtonElement>(
      '[data-pf-testid="quick-guide-ack"]'
    );
    expect(ackBtn?.textContent).toBe("开始使用");

    // Completing the tour fires onComplete exactly once
    ackBtn!.click();
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("QuickKeyModal shows inline error on empty/invalid token and toggles loading state", async () => {
    let resolveSave!: () => void;
    const onSaveToken = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve;
        })
    );
    const modal = new QuickKeyModal({} as never, { onSaveToken });
    modal.open();

    const input = modal.contentEl.querySelector<HTMLInputElement>(
      '[data-pf-testid="quick-key-input"]'
    )!;
    const inlineErr = modal.contentEl.querySelector<HTMLElement>(
      '[data-pf-testid="quick-key-inline-err"]'
    )!;
    const saveBtn = modal.contentEl.querySelector<HTMLButtonElement>(
      '[data-pf-testid="quick-key-save"]'
    )!;

    expect(inlineErr.classList.contains("pf-inline-err")).toBe(true);
    expect(inlineErr.hidden).toBe(true);
    expect(saveBtn.classList.contains("pf-loading-btn")).toBe(true);

    // Empty input triggers inline error
    input.value = "   ";
    saveBtn.click();
    expect(inlineErr.hidden).toBe(false);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(onSaveToken).not.toHaveBeenCalled();

    // Typing clears inline error
    input.value = "sk-bad token";
    input.dispatchEvent(new Event("input"));
    expect(inlineErr.hidden).toBe(true);
    expect(input.getAttribute("aria-invalid")).toBeNull();

    // Whitespace inside token triggers inline format error
    saveBtn.click();
    expect(inlineErr.hidden).toBe(false);
    expect(inlineErr.textContent).toContain("不含空格");
    expect(onSaveToken).not.toHaveBeenCalled();

    // Valid token activates loading state while awaiting save
    input.value = "Bearer   sk-abc123\n";
    input.dispatchEvent(new Event("input"));
    saveBtn.click();
    expect(saveBtn.classList.contains("is-loading")).toBe(true);
    expect(saveBtn.getAttribute("aria-busy")).toBe("true");
    expect(onSaveToken).toHaveBeenCalledWith("sk-abc123");
    resolveSave();

    await vi.waitFor(() => {
      expect(saveBtn.classList.contains("is-loading")).toBe(false);
    });
  });

  it("QuickKeyModal sanitizes pasted 'Bearer   sk-abc123\\n' before saving", async () => {
    const onSaveToken = vi.fn().mockResolvedValue(undefined);
    const modal = new QuickKeyModal({} as never, { onSaveToken });
    modal.open();

    const input = modal.contentEl.querySelector<HTMLInputElement>(
      '[data-pf-testid="quick-key-input"]'
    )!;
    const saveBtn = modal.contentEl.querySelector<HTMLButtonElement>(
      '[data-pf-testid="quick-key-save"]'
    )!;

    input.value = "Bearer   sk-abc123\n";
    saveBtn.click();

    await vi.waitFor(() => {
      expect(onSaveToken).toHaveBeenCalledTimes(1);
    });
    expect(onSaveToken).toHaveBeenCalledWith("sk-abc123");
  });

  it("FeedbackModal redacts sensitive preview and falls back to offline .zip when relayUrl is empty", async () => {
    runtimeLogger.error(
      "ocr",
      "ocr.failed",
      "Request failed with Bearer sk-1234567890abcdef12345678 email=user@example.edu"
    );

    const savedBundles: Array<{ filename: string; bytes: Uint8Array }> = [];
    const onSubmitted = vi.fn();
    const modal = new FeedbackModal({} as never, {
      pluginVersion: "2.1.15",
      relayUrl: "",
      initialTitle: "测试 Bearer sk-secretkey999999999999",
      initialDescription: "联系 user@university.edu 出现问题",
      saveBundleToVault: async (filename, bytes) => {
        savedBundles.push({ filename, bytes });
        return `/mock/${filename}`;
      },
      onSubmitted,
    });
    modal.open();

    const catSelect = modal.contentEl.querySelector<HTMLSelectElement>(
      '[data-pf-testid="feedback-category-select"]'
    )!;
    expect(catSelect.classList.contains("pf-input-compact")).toBe(true);

    const previewEl = modal.contentEl.querySelector<HTMLElement>(
      '[data-pf-testid="feedback-preview"]'
    )!;
    expect(previewEl.classList.contains("pf-kv-grid")).toBe(true);
    expect(
      previewEl.querySelectorAll(".pf-kv-row").length
    ).toBeGreaterThanOrEqual(6);
    expect(previewEl.querySelector(".pf-kv-key")).toBeTruthy();
    expect(previewEl.querySelector(".pf-kv-val .pf-mid-trunc")).toBeTruthy();
    const preview = previewEl.textContent ?? "";
    expect(preview).not.toContain("sk-secretkey999999999999");
    expect(preview).not.toContain("user@university.edu");
    expect(preview).toContain("<REDACTED");
    expect(preview).toContain("问题说明");
    expect(preview).toContain("环境信息（已隐藏密钥与笔记内容）");
    expect(preview).toContain("运行日志");
    expect(preview).toContain("KB");
    expect(preview).not.toContain("bytes");
    expect(preview).not.toContain("daemon-diagnostics.json");

    // Offline mode relabels primary CTA, hides duplicate zip button, and shows helper line
    expect(
      modal.contentEl.querySelector('[data-pf-testid="feedback-offline-hint"]')
        ?.textContent ?? ""
    ).toContain("当前为离线模式");
    expect(
      modal.contentEl.querySelector('[data-pf-testid="feedback-download-zip"]')
    ).toBeNull();
    const submitBtn = modal.contentEl.querySelector<HTMLButtonElement>(
      '[data-pf-testid="feedback-submit-btn"]'
    )!;
    expect(submitBtn.textContent).toBe("保存诊断包 (.zip)");
    submitBtn.click();

    await vi.waitFor(() => {
      expect(savedBundles.length).toBe(1);
    });
    expect(savedBundles[0].filename).toMatch(/\.zip$/);
    // Valid PKZIP local file header magic bytes: PK\x03\x04
    expect(Array.from(savedBundles[0].bytes.slice(0, 4))).toEqual([
      0x50, 0x4b, 0x03, 0x04,
    ]);
    expect(onSubmitted).toHaveBeenCalledWith(
      expect.objectContaining({ ok: true, offlineFallback: true })
    );
  });

  it("FeedbackModal falls back to offline .zip when relay endpoint is unreachable", async () => {
    const savedBundles: Array<{ filename: string; bytes: Uint8Array }> = [];
    const failingFetch = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    const onSubmitted = vi.fn();

    const modal = new FeedbackModal({} as never, {
      pluginVersion: "2.1.15",
      relayUrl: "https://relay.example.invalid/api/paperforge-feedback",
      fetchFn: failingFetch as unknown as typeof fetch,
      saveBundleToVault: async (filename, bytes) => {
        savedBundles.push({ filename, bytes });
        return `/mock/${filename}`;
      },
      onSubmitted,
    });
    modal.open();

    modal.contentEl
      .querySelector<HTMLButtonElement>(
        '[data-pf-testid="feedback-submit-btn"]'
      )!
      .click();

    await vi.waitFor(() => {
      expect(savedBundles.length).toBe(1);
    });
    expect(failingFetch).toHaveBeenCalledTimes(1);
    expect(onSubmitted).toHaveBeenCalledWith(
      expect.objectContaining({ ok: false, offlineFallback: true })
    );
    expect(
      modal.contentEl.querySelector('[data-pf-testid="feedback-status"]')
        ?.textContent ?? ""
    ).toContain("已自动导出离线诊断包");
  });

  it("FeedbackModal puts only compact daemon_summary in summary.json without duplicating daemon_diagnostics", () => {
    const modal = new FeedbackModal({} as never, {
      pluginVersion: "2.1.15",
      relayUrl: "",
    });
    const bundle = modal.buildBundle({
      ok: true,
      daemon_version: "2.1.15",
      os: "windows",
      arch: "x86_64",
      recent_errors: [{ event: "request_failed", code: "TIMEOUT" }],
      log_tail: [{ message: "heavy log line" }],
      vault_stats: {
        paperforge_db_exists: true,
        paperforge_db_bytes: 12345,
        paper_count: 973,
      },
      companions: {
        "paperforge-ocr": { installed: true, executable: true },
        "paperforge-trans": { installed: true, executable: true },
        "paperforge-fetch": { installed: false, executable: false },
        "paperforge-embed": { installed: true, executable: true },
      },
    });
    expect(bundle.fileNames).toContain("summary.json");
    expect(bundle.fileNames).toContain("daemon-diagnostics.json");
    expect(bundle.previewMarkdown).toContain('"daemon_summary"');
    expect(bundle.previewMarkdown).not.toContain('"daemon_diagnostics"');
    expect(bundle.previewMarkdown).toContain('"paper_count": 973');
    expect(bundle.previewMarkdown).toContain('"companions_ready": 3');
    expect(bundle.previewMarkdown).toContain('"recent_error_count": 1');
    expect(bundle.previewMarkdown).toContain('"has_errors": true');
    expect(bundle.previewMarkdown).not.toContain("heavy log line");
  });

  it("renderWebVpnProofCard renders honest partial / verified / not_working badges accurately", () => {
    const partialHost = document.createElement("div");
    renderWebVpnProofCard(partialHost, {
      verification_proof: {
        layer1_ticket: {
          status: "pass",
          detail_zh: "本地票据存在（仅代表曾经登录）",
        },
        layer2_gateway: { status: "skipped", detail_zh: "未执行实测" },
        layer3_publisher: { status: "unknown", detail_zh: "暂无记录" },
        honest_verdict: {
          level: "partial",
          headline_zh: "仅本地有票据，未做实时网关验证",
        },
      },
    });
    expect(
      partialHost
        .querySelector('[data-pf-proof-layer="layer1"] .pf-webvpn-proof-badge')
        ?.classList.contains("is-pass")
    ).toBe(true);
    expect(
      partialHost
        .querySelector('[data-pf-proof-layer="layer2"] .pf-webvpn-proof-badge')
        ?.classList.contains("is-skipped")
    ).toBe(true);
    expect(
      partialHost
        .querySelector('[data-pf-proof-layer="layer3"] .pf-webvpn-proof-badge')
        ?.classList.contains("is-unknown")
    ).toBe(true);
    expect(
      partialHost
        .querySelector(".pf-webvpn-proof-verdict")
        ?.getAttribute("data-pf-verdict-level")
    ).toBe("partial");

    const verifiedHost = document.createElement("div");
    renderWebVpnProofCard(verifiedHost, {
      verification_proof: {
        layer1_ticket: { status: "pass", detail_zh: "票据有效" },
        layer2_gateway: { status: "pass", detail_zh: "网关 HTTP 200" },
        layer3_publisher: { status: "pass", detail_zh: "未检测到拦截" },
        honest_verdict: { level: "verified", headline_zh: "通道可用" },
      },
    });
    expect(
      verifiedHost
        .querySelector(".pf-webvpn-proof-verdict .pf-webvpn-proof-badge")
        ?.classList.contains("is-pass")
    ).toBe(true);

    const failHost = document.createElement("div");
    renderWebVpnProofCard(failHost, {
      verification_proof: {
        layer1_ticket: { status: "pass", detail_zh: "票据存在" },
        layer2_gateway: { status: "fail", detail_zh: "重定向至登录页" },
        layer3_publisher: { status: "unknown", detail_zh: "跳过" },
        honest_verdict: { level: "not_working", headline_zh: "登录态已过期" },
      },
    });
    expect(
      failHost
        .querySelector('[data-pf-proof-layer="layer2"] .pf-webvpn-proof-badge')
        ?.classList.contains("is-fail")
    ).toBe(true);
    expect(
      failHost
        .querySelector(".pf-webvpn-proof-verdict .pf-webvpn-proof-badge")
        ?.classList.contains("is-fail")
    ).toBe(true);
  });

  it("settings.ts wires topbar help/feedback, Tab 5 honest note & 4 identities, and obeys copy rules", () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, "../src/settings.ts"),
      "utf-8"
    );
    expect(src).toContain("? 使用指南");
    expect(src).toContain("反馈问题");
    expect(src).toContain("pf-settings-topbar-help");
    expect(src).toContain("在校校园网直连");
    expect(src).toContain("校外走学校 WebVPN");
    expect(src).toContain("海外 / 无校内权限（仅开放获取）");
    expect(src).toContain("暂不自动下载，手动拖 PDF");
    expect(src).toContain("实测通道是否真生效");
    expect(src).toContain("导入离线引擎包");
    expect(src).toContain("导出脱敏诊断包 / 发送反馈");
    expect(src).not.toContain("高清 OCR 重解析");
    expect(src).not.toContain("new Notice(");
    expect(src).not.toContain("缺 PDF");
    expect(src).not.toContain("缺少 PDF");
  });
});
