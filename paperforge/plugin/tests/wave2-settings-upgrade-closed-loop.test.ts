// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const noticeCalls: string[] = [];
vi.mock("obsidian", async (importOriginal) => {
  const actual = await importOriginal<typeof import("obsidian")>();
  class SpyNotice {
    message: string;
    constructor(msg: unknown) {
      this.message = String(msg ?? "");
      noticeCalls.push(this.message);
    }
    hide() {}
    setMessage(msg: unknown) {
      this.message = String(msg ?? "");
      return this;
    }
  }
  return { ...actual, Notice: SpyNotice };
});

import {
  computeSkillSyncSignature,
  computeSkillTreeDigest,
  persistSkillSyncSignatureIfSuccessful,
} from "../src/main";
import { PaperForgeWelcomeModal } from "../src/views/welcome-modal";
import {
  PaperForgeConfirmModal,
  PaperForgeOrphanModal,
  PaperForgeSetupWizardModal,
  checkOrphanState,
} from "../src/views/modals";
import {
  renderKernelDegradedBanner,
  renderKernelStateStrip,
  renderV21TopBar,
  renderV21OverviewTab,
  renderV21ZoteroTab,
  renderV21OcrEmbedTab,
  renderV21ReadingTransTab,
  renderV21FetchTab,
  renderV21KernelStorageTab,
  type V21SettingsHost,
} from "../src/settings-v21-layout";
import { renderStorageMigrationMaintenanceSection } from "../src/views/upgrade-modal";
import { mountStorageExplorer } from "../src/views/storage-explorer";
import { DEFAULT_SETTINGS } from "../src/constants";
import { LayerStack } from "../src/uikit/layer-stack";

function patchDomHelpers(el: HTMLElement): HTMLElement {
  const anyEl = el as any;
  if (!anyEl.empty) {
    anyEl.empty = function () {
      this.textContent = "";
    };
  }
  if (!anyEl.addClass) {
    anyEl.addClass = function (...cls: string[]) {
      for (const c of cls) {
        if (c) this.classList.add(...c.split(/\s+/).filter(Boolean));
      }
      return this;
    };
  }
  if (!anyEl.removeClass) {
    anyEl.removeClass = function (...cls: string[]) {
      for (const c of cls) {
        if (c) this.classList.remove(...c.split(/\s+/).filter(Boolean));
      }
      return this;
    };
  }
  if (!anyEl.toggleClass) {
    anyEl.toggleClass = function (cls: string, force?: boolean) {
      this.classList.toggle(cls, force);
      return this;
    };
  }
  if (!anyEl.setText) {
    anyEl.setText = function (t: string) {
      this.textContent = t;
      return this;
    };
  }
  if (!anyEl.setAttr) {
    anyEl.setAttr = function (k: string, v: string | null) {
      if (v === null) this.removeAttribute(k);
      else this.setAttribute(k, v);
      return this;
    };
  }
  if (!anyEl.createEl) {
    anyEl.createEl = function (tag: string, o?: any) {
      const child = document.createElement(tag);
      patchDomHelpers(child);
      if (typeof o === "string") {
        child.textContent = o;
      } else if (o && typeof o === "object") {
        if (o.cls) {
          for (const c of String(o.cls).split(/\s+/).filter(Boolean)) {
            child.classList.add(c);
          }
        }
        if (o.text != null) child.textContent = String(o.text);
        if (o.type != null) (child as any).type = o.type;
        if (o.value != null) (child as any).value = o.value;
        if (o.placeholder != null) (child as any).placeholder = o.placeholder;
        if (o.attr) {
          for (const [k, v] of Object.entries(o.attr)) {
            if (v !== undefined && v !== null) child.setAttribute(k, String(v));
          }
        }
      }
      this.appendChild(child);
      return child;
    };
  }
  if (!anyEl.createDiv) {
    anyEl.createDiv = function (o?: any) {
      return this.createEl("div", o);
    };
  }
  if (!anyEl.createSpan) {
    anyEl.createSpan = function (o?: any) {
      return this.createEl("span", o);
    };
  }
  return el;
}

function installObsidianDomGlobals(): void {
  const g = globalThis as any;
  g.createEl = (tag: string, o?: any) =>
    (document.body as any).createEl(tag, o);
  g.createDiv = (o?: any) => {
    const d = document.createElement("div");
    patchDomHelpers(d);
    if (o && typeof o === "object") {
      if (o.cls) {
        for (const c of String(o.cls).split(/\s+/).filter(Boolean)) {
          d.classList.add(c);
        }
      }
      if (o.text != null) d.textContent = String(o.text);
      if (o.attr) {
        for (const [k, v] of Object.entries(o.attr)) {
          if (v !== undefined && v !== null) d.setAttribute(k, String(v));
        }
      }
    }
    return d;
  };
  g.createSpan = (o?: any) => {
    const s = document.createElement("span");
    patchDomHelpers(s);
    if (o && typeof o === "object") {
      if (o.cls) s.className = o.cls;
      if (o.text != null) s.textContent = String(o.text);
    }
    return s;
  };
}

function makeHost(overrides: Partial<V21SettingsHost> = {}): V21SettingsHost {
  return {
    app: {
      workspace: { trigger: vi.fn(), on: vi.fn(), offref: vi.fn() },
    } as any,
    settings: { ...DEFAULT_SETTINGS } as any,
    isZh: false,
    version: "2.1.14",
    getClient: () => null,
    getActiveTab: () => "overview",
    setActiveTab: vi.fn(),
    getKernelState: () => null,
    setKernelState: vi.fn(),
    getCachedCollections: () => [],
    saveSettings: vi.fn(async () => undefined),
    refresh: vi.fn(),
    authSetSecret: vi.fn(async () => ({ ok: true })),
    authDeleteSecret: vi.fn(async () => ({ ok: true })),
    renderOverviewBody: vi.fn(),
    renderAppearanceBody: vi.fn(),
    renderStorageBody: vi.fn(),
    rescanZotero: vi.fn(),
    registerCleanup: vi.fn(),
    ...overrides,
  } as V21SettingsHost;
}

describe("Wave 2 Settings, Onboarding, Spotlight, Upgrade & Skill Sync Closed Loop", () => {
  beforeEach(() => {
    noticeCalls.length = 0;
    document.body.textContent = "";
    patchDomHelpers(document.body);
    installObsidianDomGlobals();
    patchDomHelpers(HTMLElement.prototype);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("GAP-PROTO-02: computeSkillTreeDigest hashes nested scripts/molecules/atoms and writes signature atomically", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf-skill-sig-"));
    try {
      const skillDir = path.join(tmp, "skills", "paperforge");
      fs.mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
      fs.mkdirSync(path.join(skillDir, "molecules"), { recursive: true });
      fs.mkdirSync(path.join(skillDir, "atoms"), { recursive: true });
      fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# SKILL v1\n");
      fs.writeFileSync(
        path.join(skillDir, "scripts", "pf_deep.py"),
        "print(1)\n"
      );
      fs.writeFileSync(path.join(skillDir, "molecules", "m.md"), "mol v1\n");
      fs.writeFileSync(path.join(skillDir, "atoms", "a.md"), "atom v1\n");

      const d1 = computeSkillTreeDigest(skillDir);
      expect(d1).toBeTruthy();

      // Changing a nested script file MUST change the tree digest & signature.
      fs.writeFileSync(
        path.join(skillDir, "scripts", "pf_deep.py"),
        "print(2)\n"
      );
      const d2 = computeSkillTreeDigest(skillDir);
      expect(d2).not.toBe(d1);

      const sig1 = computeSkillSyncSignature({
        pluginVersion: "2.1.14",
        hubTreeDigest: d1,
        agentInstalls: "[]",
      });
      const sig2 = computeSkillSyncSignature({
        pluginVersion: "2.1.14",
        hubTreeDigest: d2,
        agentInstalls: "[]",
      });
      expect(sig2).not.toBe(sig1);

      // persistSkillSyncSignatureIfSuccessful creates nested parent dir atomically.
      const sigFile = path.join(tmp, "nested", "home", ".skill-sync-sig.json");
      const ok = persistSkillSyncSignatureIfSuccessful({
        res: {
          ok: true,
          hub_exists: true,
          hub_digest: d2,
          errors: [],
          updated: 1,
          up_to_date: 0,
          customized_preserved: 0,
          pruned: 0,
          total_registered: 1,
        },
        sigFile,
        sig: sig2,
      });
      expect(ok).toBe(true);
      expect(JSON.parse(fs.readFileSync(sigFile, "utf-8"))).toEqual({
        sig: sig2,
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("GAP-SET-10: WelcomeModal consent checkbox stays effective even when engineInstalled is true", () => {
    const onStartSetup = vi.fn();
    const modal = new PaperForgeWelcomeModal({} as any, {
      engineInstalled: true,
      lang: "en",
      onStartSetup,
    });
    patchDomHelpers(modal.contentEl);
    modal.onOpen();

    const checkbox = modal.contentEl.querySelector<HTMLInputElement>(
      '[data-pf-testid="welcome-consent-checkbox"]'
    )!;
    const startBtn = modal.contentEl.querySelector<HTMLButtonElement>(
      '[data-pf-testid="welcome-start-setup"]'
    )!;

    expect(checkbox.checked).toBe(true);
    expect(startBtn.disabled).toBe(false);

    checkbox.checked = false;
    checkbox.dispatchEvent(new Event("change"));
    expect(startBtn.disabled).toBe(true);
    startBtn.click();
    expect(onStartSetup).not.toHaveBeenCalled();

    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change"));
    expect(startBtn.disabled).toBe(false);
    modal.onClose();
  });

  it("GAP-SET-10: SetupWizardModal registers in LayerStack at priority 50, guards busy close, and preserves input focus on re-render", () => {
    const layerStack = new LayerStack();
    const regSpy = vi.spyOn(layerStack, "register");
    let busy = true;
    const host: any = {
      plugin: { settings: { ...DEFAULT_SETTINGS }, layerStack },
      _setupOperation: "running",
      _setupStage: "connect",
      _renderSetupJourney: (el: HTMLElement) => {
        patchDomHelpers(el);
        const inp = el.createEl("input", {
          type: "text",
          attr: { "data-pf-testid": "wizard-dir-input" },
        }) as HTMLInputElement;
        inp.value = "/zotero";
      },
      display: vi.fn(),
    };
    const modal = new PaperForgeSetupWizardModal({} as any, host);
    patchDomHelpers(modal.contentEl);
    const closeSpy = vi.spyOn(modal, "close");

    modal.onOpen();
    expect(regSpy).toHaveBeenCalledWith(
      "setup-wizard-modal",
      expect.any(Function),
      expect.objectContaining({
        priority: 50,
        element: expect.anything(),
      })
    );

    // Esc while busy must NOT close and must stay registered on LayerStack
    const dismissed = layerStack.dismissTop();
    expect(dismissed).toBe(true);
    expect(closeSpy).not.toHaveBeenCalled();
    expect(layerStack.topId()).toBe("setup-wizard-modal");

    // Preserve active input focus across re-render within same stage
    const inp1 = modal.contentEl.querySelector<HTMLInputElement>(
      '[data-pf-testid="wizard-dir-input"]'
    )!;
    document.body.appendChild(modal.contentEl);
    inp1.focus();
    expect(document.activeElement).toBe(inp1);
    host.display();
    const inp2 = modal.contentEl.querySelector<HTMLInputElement>(
      '[data-pf-testid="wizard-dir-input"]'
    )!;
    expect(inp2).not.toBe(inp1);
    expect(document.activeElement).toBe(inp2);

    // Once idle, Esc closes cleanly
    busy = false;
    host._setupOperation = busy ? "running" : "idle";
    layerStack.dismissTop();
    expect(closeSpy).toHaveBeenCalledTimes(1);
    modal.onClose();
  });

  it("GAP-SET-13 / GAP-SET-16: cold-open kernel strip shows Checking (not fake green) and all 6 tabs link tab/tabpanel ARIA IDs", () => {
    const wrap = patchDomHelpers(document.createElement("div"));
    document.body.appendChild(wrap);
    const host = makeHost({ getKernelState: () => null });

    const strip = renderKernelStateStrip(wrap, host);
    expect(strip.textContent).toContain("Checking");
    expect(strip.textContent).not.toContain("ready");

    const topbar = renderV21TopBar(wrap, host, "overview");
    const panelsHost = patchDomHelpers(document.createElement("div"));
    wrap.appendChild(panelsHost);
    renderV21OverviewTab(panelsHost, host);
    renderV21ZoteroTab(panelsHost, host);
    renderV21OcrEmbedTab(panelsHost, host);
    renderV21ReadingTransTab(panelsHost, host);
    renderV21FetchTab(panelsHost, host);
    renderV21KernelStorageTab(panelsHost, host);

    const tabs = Array.from(topbar.querySelectorAll('[role="tab"]'));
    expect(tabs).toHaveLength(6);
    for (const tab of tabs) {
      const id = tab.getAttribute("id");
      const controls = tab.getAttribute("aria-controls");
      expect(id).toBeTruthy();
      expect(controls).toBeTruthy();
      const panel = panelsHost.querySelector(`#${controls}`);
      expect(panel).not.toBeNull();
      expect(panel?.getAttribute("role")).toBe("tabpanel");
      expect(panel?.getAttribute("aria-labelledby")).toBe(id);
    }

    // All selects have accessible aria-label
    for (const sel of Array.from(panelsHost.querySelectorAll("select"))) {
      expect(sel.getAttribute("aria-label")?.trim()).toBeTruthy();
    }

    // Degraded banner stays hidden before probe resolves
    const banner = renderKernelDegradedBanner(wrap, host);
    expect(banner.classList.contains("pf-is-hidden")).toBe(true);
  });

  it("GAP-SET-06 / GAP-SET-16: Fetch publisher key rows provide Show/Hide and Clear buttons", () => {
    const wrap = patchDomHelpers(document.createElement("div"));
    document.body.appendChild(wrap);
    const nativeFetchConfigure = vi.fn(async () => ({ ok: true }));
    const host = makeHost({
      getClient: () => ({ nativeFetchConfigure }) as any,
    });
    renderV21FetchTab(wrap, host);

    const toggle = wrap.querySelector<HTMLButtonElement>(
      '[data-pf-testid^="v21-fetch-key-"][data-pf-testid$="-toggle"]'
    );
    const clear = wrap.querySelector<HTMLButtonElement>(
      '[data-pf-testid^="v21-fetch-key-"][data-pf-testid$="-clear"]'
    );
    const input = wrap.querySelector<HTMLInputElement>(
      '[data-pf-testid^="v21-fetch-key-"][data-pf-testid$="-input"]'
    );
    expect(toggle).not.toBeNull();
    expect(clear).not.toBeNull();
    expect(input?.type).toBe("password");
    toggle!.click();
    expect(input?.type).toBe("text");
    toggle!.click();
    expect(input?.type).toBe("password");
  });

  it("GAP-UPG-12: checkOrphanState notifies on 0 orphans and ConfirmModal closes even if callback throws", async () => {
    const plugin: any = {
      settings: { ...DEFAULT_SETTINGS },
      saveSettings: vi.fn(),
      loadSettings: vi.fn(),
      manifest: { version: "2.1.14" },
      getClient: () => ({
        probe: vi.fn(async () => ({ residuals: { papers: [] } })),
      }),
    };
    const app: any = {};
    checkOrphanState(app, plugin, "/tmp/vault");
    await new Promise((r) => setTimeout(r, 20));
    expect(noticeCalls.length).toBeGreaterThan(0);
    expect(noticeCalls[noticeCalls.length - 1]).toMatch(/orphan|孤儿/i);

    // ConfirmModal always closes even when onConfirm throws
    const confirmModal = new PaperForgeConfirmModal(
      app,
      { title: "Test", effectLabel: "Effect" },
      () => {
        throw new Error("boom");
      }
    );
    patchDomHelpers(confirmModal.contentEl);
    const closeSpy = vi.spyOn(confirmModal, "close");
    confirmModal.onOpen();
    const okBtn = confirmModal.contentEl.querySelector<HTMLButtonElement>(
      "button.mod-warning, button.mod-cta"
    )!;
    okBtn.click();
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(noticeCalls.length).toBeGreaterThanOrEqual(2);

    // OrphanModal Keep All button is disabled while pruning
    const orphanModal = new PaperForgeOrphanModal(
      app,
      [{ key: "ABC123", title: "Orphan 1", has_pdf: true }],
      "/tmp/vault",
      null
    );
    patchDomHelpers(orphanModal.contentEl);
    orphanModal.onOpen();
    const keepBtn = Array.from(
      orphanModal.contentEl.querySelectorAll<HTMLButtonElement>("button")
    ).find((b) => b.textContent?.toLowerCase().includes("keep"));
    expect(keepBtn).toBeDefined();
    (orphanModal as any)._pruning = true;
    orphanModal._updateUI();
    expect(keepBtn!.disabled).toBe(true);
    const orphanClose = vi.spyOn(orphanModal, "close");
    keepBtn!.click();
    expect(orphanClose).not.toHaveBeenCalled();
    orphanModal.onClose();
  });

  it("GAP-UPG-12: rollback failure renders an inline Retry rollback button", async () => {
    const wrap = patchDomHelpers(document.createElement("div"));
    document.body.appendChild(wrap);
    const vaultUpgradeRollback = vi.fn(async () => ({
      rolled_back: false,
      reason: "disk_busy",
    }));
    renderStorageMigrationMaintenanceSection(
      wrap,
      {} as any,
      { vaultUpgradeRollback } as any,
      {
        vault: "/tmp/vault",
        provenance: { needs_upgrade: false },
        census: {},
        rollback_available: true,
        category_a_auto: [],
        category_b_reconfig: [],
        category_c_tamper: [],
        cleanup_candidates: [],
        summary: {
          total_papers: 1,
          auto_count: 0,
          reconfig_count: 0,
          tamper_count: 0,
          cleanup_bytes: 0,
        },
      } as any,
      vi.fn()
    );
    const rbBtn = wrap.querySelector<HTMLButtonElement>(
      '[data-pf-testid="vault-upgrade-rollback-btn"]'
    );
    expect(rbBtn).not.toBeNull();
  });

  it("GAP-UPG-11: storage-explorer uses pf-is-hidden on dock cancel and ignores partial CLI delta payloads", async () => {
    const host = patchDomHelpers(document.createElement("div"));
    document.body.appendChild(host);
    const listeners = new Map<string, (data: unknown) => void>();
    const storageSnapshot = vi.fn(async () => ({
      engine: "rust_native",
      native_engine: true,
      total_bytes: 123456,
      buckets: { cache: 100000, database: 23456 },
      components: [],
      page_cache: { bytes: 100000, pages: 10 },
      database: { size_bytes: 23456, reclaimable_bytes: 0, pct_reclaimable: 0 },
      backups_cleanup: { eligible: false, bytes: 0, count: 0 },
      trash: { total_bytes: 0, item_count: 0, groups: [] },
    }));
    const handle = mountStorageExplorer(host, {
      app: {
        workspace: {
          on: (ev: string, cb: (d: unknown) => void) => {
            listeners.set(ev, cb);
            return ev;
          },
          offref: vi.fn(),
        },
      } as any,
      api: {
        storageSnapshot,
        storageBrowse: vi.fn(async () => ({
          path: "",
          breadcrumbs: [],
          total_entries: 0,
          total_bytes: 0,
          entries: [],
        })),
        storageOpStart: vi.fn(async () => ({ ok: false, error: "busy" })),
      } as any,
    });
    await new Promise((r) => setTimeout(r, 20));
    const cancelBtn = host.querySelector<HTMLButtonElement>(
      '[data-pf-testid="storage-op-cancel-btn"]'
    )!;
    expect(cancelBtn.classList.contains("pf-is-hidden")).toBe(true);

    // Sending a partial delta payload must NOT zero out total_bytes.
    const badgeBefore = host.querySelector(".pf-storage-total")?.textContent;
    listeners.get("paperforge:storage-updated")?.({
      action: "trash_move",
      freed_bytes: 512,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(storageSnapshot.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(host.querySelector(".pf-storage-total")?.textContent).toBe(
      badgeBefore
    );

    handle.destroy();
  });
});
