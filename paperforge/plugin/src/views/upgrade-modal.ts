/**
 * Iceberg Non-Blocking Vault Upgrade UI & Deferred Maintenance Drawer (ADR-018).
 *
 * Design principles (aligned with DESIGN.md, ADR-016, ADR-017):
 * 1. Never lock out reading: Companion & Settings render a calm inline banner
 *    only when `provenance.needs_upgrade === true`; dismissing hides it for the
 *    session while reading, search, and PDF annotation stay unlocked.
 * 2. Iceberg Progressive Disclosure: 1-sentence safety promise + compact
 *    tabular-numeral summary + single primary CTA (`立即无损升级`), with technical
 *    change rows tucked inside a smooth 220ms chevron disclosure drawer.
 * 3. Two-Speed Cutover + Background Handoff: executes `a bounded O(1) `fastCutover`
 *    in the modal, draws a spring completion check, and hands off progressive
 *    workspace/OCR healing to `ControlDaemon` + `.pf-global-activity-strip`.
 * 4. Deferred Storage Cleanup & Time-Machine Rollback in Settings: residual
 *    candidates are moved to `.paperforge/trash/` ONLY when explicitly selected,
 *    and 1-click rollback restores the pre-upgrade layout losslessly.
 */

import { App } from "obsidian";
import { pfNotify } from "../services/notify";
import type {
  PaperForgeClient,
  VaultUpgradePlanDto,
  VaultCleanupCandidateDto,
  ZoteroDetectDto,
} from "../client";
import { getActiveLang, t } from "../i18n";
import { formatHumanError } from "../services/feedback";
import {
  computeVeteranZoteroPreselection,
  evaluateZoteroImportScope,
  type VeteranZoteroPreselection,
} from "../services/zotero-import-scope";
import { createPfIconBtn, setPfIcon } from "./icons";
import { PaperForgeConfirmModal, PaperForgeModal } from "./modals";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface UpgradeZoteroContext {
  currentSourceMode: "sqlite" | "bbt";
  currentSelectedCollections: string[];
  zoteroDataDir: string;
  legacyDomainNames: string[];
  hasManualBbtExports: boolean;
  explicitSourceModeInConfig: boolean;
  onCommitZoteroConfig: (choice: {
    zoteroSourceMode: "sqlite" | "bbt";
    zoteroSelectedCollections: string[];
    zoteroDataDir?: string;
  }) => Promise<void>;
}

export const HEAVY_LEGACY_INDEXED_FILE_THRESHOLD = 2000;

export function resolveLegacyEngineDir(
  plan?: VaultUpgradePlanDto | null
): string | null {
  const direct = String(plan?.provenance?.legacy_engine_dir ?? "").trim();
  if (direct) return direct;
  const lists = [
    ...(Array.isArray(plan?.provenance?.tier1_evidence)
      ? plan.provenance.tier1_evidence
      : []),
    ...(Array.isArray(plan?.provenance?.signals)
      ? plan.provenance.signals
      : []),
  ];
  for (const prefix of ["legacy_engine_dir:", "configured_legacy_engine:"]) {
    for (const item of lists) {
      if (typeof item === "string" && item.startsWith(prefix)) {
        const rel = item.slice(prefix.length).trim();
        if (rel) return rel;
      }
    }
  }
  return null;
}

export function countLegacyIndexedFiles(
  app: App,
  legacyEngineDir?: string | null
): number {
  const rel = String(legacyEngineDir ?? "")
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .trim();
  if (!rel || rel.startsWith(".")) return 0;
  const prefix = `${rel.toLowerCase()}/`;
  const files = app?.vault?.getFiles?.() ?? [];
  let count = 0;
  for (const f of files) {
    const p = String((f as { path?: string })?.path ?? "")
      .replace(/\\/g, "/")
      .toLowerCase();
    if (p.startsWith(prefix)) {
      count += 1;
    }
  }
  return count;
}

/** Hard cap so one vault's cache clear can never blast an unbounded delete set. */
export const MAX_INDEXEDDB_CACHE_DELETIONS = 32;
const HEAVY_CACHE_CLEAR_TIMEOUT_MS = 500;
const HEAVY_ARM_TIMEOUT_MS = 35_000;
const HEAVY_SAVE_TIMEOUT_MS = 10_000;
const HELPER_ARM_COOLDOWN_MS = 30_000;

/** Settle p within ms for call sites that must share one bounded, single-shot rule; a late settle is ignored and never rejects unhandled. */
async function settleWithin<T>(
  p: Promise<T>,
  ms: number
): Promise<
  | { timedOut: true }
  | { timedOut: false; failed: boolean; value: T | undefined }
> {
  const guarded = p.then(
    (value) => ({ timedOut: false as const, failed: false, value }),
    () => ({ timedOut: false as const, failed: true, value: undefined })
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ timedOut: true }>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), Math.max(0, ms));
  });
  try {
    return await Promise.race([guarded, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Safely clear Obsidian IndexedDB caches scoped STRICTLY to the active vault (app.appId).
 * Other vaults in the same Obsidian profile are NEVER touched.
 *
 * Bounded total work: enumeration AND all deletions share one timeoutMs
 * deadline, deletions run sequentially, and more than
 * MAX_INDEXEDDB_CACHE_DELETIONS targets aborts before any delete is issued.
 * complete is false when enumeration/any delete timed out or errored, the
 * API is unavailable, or the appId cannot scope the clear — callers must stop
 * instead of proceeding as if the cache were cleared. A delete reporting
 * onblocked is queued by the browser and finalizes when the window closes,
 * so it counts as requested (listed in blocked), not as a failure.
 */
export async function clearCurrentVaultIndexedDbCache(
  app: App,
  timeoutMs = 500
): Promise<{
  appId: string;
  requested: string[];
  complete: boolean;
  pending: string[];
  blocked: string[];
}> {
  const appId = String(
    (app as unknown as { appId?: unknown })?.appId ?? ""
  ).trim();
  const incomplete = (
    id: string,
    pending: string[] = [],
    blocked: string[] = []
  ) => ({
    appId: id,
    requested: [] as string[],
    complete: false,
    pending,
    blocked,
  });
  if (appId.length < 8) {
    return incomplete("");
  }
  const idb = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  if (
    !idb ||
    typeof idb.databases !== "function" ||
    typeof idb.deleteDatabase !== "function"
  ) {
    return incomplete(appId);
  }
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const remaining = () => Math.max(0, deadline - Date.now());

  let allDbs: Array<{ name?: string }>;
  try {
    const listed = await settleWithin<Array<{ name?: string }>>(
      idb.databases(),
      remaining()
    );
    if (listed.timedOut || listed.failed) return incomplete(appId);
    allDbs = listed.value ?? [];
  } catch {
    return incomplete(appId);
  }
  const targets = allDbs
    .map((d) => String(d?.name ?? ""))
    .filter(
      (name) =>
        name === appId ||
        name.startsWith(appId + "-") ||
        name.startsWith(appId + "_")
    );
  if (targets.length > MAX_INDEXEDDB_CACHE_DELETIONS) {
    return incomplete(appId, targets.slice(0, MAX_INDEXEDDB_CACHE_DELETIONS));
  }

  const requested: string[] = [];
  const blocked: string[] = [];
  const pending: string[] = [];
  for (const name of targets) {
    const budget = remaining();
    if (budget <= 0) {
      pending.push(name);
      continue;
    }
    const outcome = await new Promise<"deleted" | "blocked" | "failed">(
      (resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (o: "deleted" | "blocked" | "failed") => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(o);
        };
        timer = setTimeout(() => finish("failed"), budget);
        try {
          const req = idb.deleteDatabase(name);
          req.onsuccess = () => finish("deleted");
          req.onerror = () => finish("failed");
          req.onblocked = () => finish("blocked");
        } catch {
          finish("failed");
        }
      }
    );
    requested.push(name);
    if (outcome === "blocked") blocked.push(name);
    else if (outcome === "failed") pending.push(name);
  }
  return {
    appId,
    requested,
    complete: pending.length === 0,
    pending,
    blocked,
  };
}

export function triggerObsidianReload(app: App): void {
  const cmdApp = app as unknown as {
    commands?: { executeCommandById?: (id: string) => unknown };
  };
  if (typeof cmdApp?.commands?.executeCommandById === "function") {
    cmdApp.commands.executeCommandById("app:reload");
    return;
  }
  globalThis.window?.location?.reload?.();
}

export interface UpgradeModalCallbacks {
  onUpgraded?: (meta?: { healSubmitted?: boolean }) => Promise<void> | void;
  onBeforeHeavyReload?: () => Promise<void> | void;
  onDismissForSession?: () => void;
  onClosed?: () => void;
  zoteroContext?: UpgradeZoteroContext;
}

export class PaperForgeUpgradeModal extends PaperForgeModal {
  private _plan: VaultUpgradePlanDto;
  private readonly _client: PaperForgeClient;
  private readonly _callbacks: UpgradeModalCallbacks;
  private _expanded = false;
  private _busy = false;
  private _legacyIndexedCount = 0;
  private _zoteroMode: "sqlite" | "bbt";
  private _zoteroSelected: string[];
  private _zoteroDetectData: ZoteroDetectDto | null = null;
  private _zoteroDetectLoading = false;
  private _zoteroPreselection: VeteranZoteroPreselection | null = null;
  private _zoteroSectionEl: HTMLElement | null = null;
  private _statusSlotEl: HTMLElement | null = null;
  private _progressTimer: ReturnType<typeof setInterval> | null = null;
  private _closed = false;
  private _runGeneration = 0;
  private _closeRequested = false;
  private _baseApplied = false;
  private _zoteroCommitted = false;
  private _healSettled = false;
  private _healSubmitted = false;
  private _zoteroDetectPromise: Promise<void> | null = null;
  private _zoteroDetectFailed = false;
  private _lastHelperArmAt = 0;

  constructor(
    app: App,
    client: PaperForgeClient,
    plan: VaultUpgradePlanDto,
    callbacks: UpgradeModalCallbacks = {}
  ) {
    super(app);
    this._client = client;
    this._plan = plan;
    this._callbacks = callbacks;
    const zctx = callbacks.zoteroContext;
    this._zoteroMode =
      zctx &&
      zctx.explicitSourceModeInConfig &&
      zctx.currentSourceMode === "bbt"
        ? "bbt"
        : "sqlite";
    this._zoteroSelected = Array.isArray(zctx?.currentSelectedCollections)
      ? [...zctx.currentSelectedCollections]
      : [];
  }

  private _notifyBusyCloseBlocked(): void {
    const isZh = getActiveLang(this.app) === "zh";
    pfNotify(
      { app: this.app },
      isZh
        ? "正在迁移中，请等待当前步骤完成。"
        : "Migration is in progress. Please wait for the current step to finish.",
      3000
    );
  }

  onOpen(): void {
    this._runGeneration += 1;
    this._closed = false;
    this._closeRequested = false;
    this._render();
    this.installA11y({
      role: "dialog",
      canClose: () => !this._busy,
      onBlockedClose: () => this._notifyBusyCloseBlocked(),
    });
    this._a11yHandle?.focusInitial();
    if (this._callbacks.zoteroContext) {
      this._zoteroDetectPromise = this._loadZoteroCollections();
    }
  }

  onClose(): void {
    // Invalidate every pending continuation from this open session.
    this._runGeneration += 1;
    this._closed = true;
    this._clearProgressTimer();
    this.cleanupA11y();
    this._zoteroSectionEl = null;
    this._statusSlotEl = null;
    this.contentEl.empty();
    try {
      this._callbacks.onClosed?.();
    } catch {
      // Closing must never fail because a callback did.
    }
  }

  private _clearProgressTimer(): void {
    if (this._progressTimer !== null) {
      clearInterval(this._progressTimer);
      this._progressTimer = null;
    }
  }

  private async _loadZoteroCollections(): Promise<void> {
    const zctx = this._callbacks.zoteroContext;
    if (!zctx || typeof this._client?.zoteroDetect !== "function") return;
    const gen = this._runGeneration;
    this._zoteroDetectLoading = true;
    this._zoteroDetectFailed = false;
    this._renderZoteroSection();
    try {
      const detected = await this._client.zoteroDetect(
        zctx.zoteroDataDir || undefined
      );
      if (this._isStale(gen)) return;
      this._zoteroDetectData = detected;
      if (detected.found && Array.isArray(detected.collections)) {
        const pre = computeVeteranZoteroPreselection({
          collections: detected.collections,
          existingSelected: this._zoteroSelected,
          legacyDomainNames: zctx.legacyDomainNames,
        });
        this._zoteroPreselection = pre;
        this._zoteroSelected = [...pre.selectedKeys];
      }
    } catch {
      if (!this._isStale(gen)) this._zoteroDetectFailed = true;
    } finally {
      this._zoteroDetectLoading = false;
      if (!this._isStale(gen)) {
        this._renderZoteroSection();
      }
    }
  }

  private _isStale(gen: number): boolean {
    return this._closed || gen !== this._runGeneration;
  }

  /** Close at most once per open session, and never from a stale continuation. */
  private _closeOnce(gen: number): boolean {
    if (this._isStale(gen) || this._closeRequested) return false;
    this._closeRequested = true;
    this.close();
    return true;
  }

  private _resetRunButtons(
    applyBtn: HTMLButtonElement,
    deferBtn: HTMLButtonElement,
    label: string
  ): void {
    applyBtn.disabled = false;
    deferBtn.disabled = false;
    applyBtn.setText(label);
    this._busy = false;
  }

  private _failRun(
    statusSlot: HTMLElement,
    applyBtn: HTMLButtonElement,
    deferBtn: HTMLButtonElement,
    text: string
  ): void {
    this._clearProgressTimer();
    this._busy = false;
    statusSlot.empty();
    statusSlot.createDiv({
      cls: "pf-upgrade-error-msg",
      attr: { "data-pf-testid": "upgrade-error-msg" },
      text,
    });
    applyBtn.disabled = false;
    deferBtn.disabled = false;
    applyBtn.setText(
      this._baseApplied
        ? t("upgrade_btn_retry_remaining")
        : t("upgrade_btn_retry")
    );
  }

  /**
   * Selection that may be committed. With a successful scan this is the
   * evaluated explicit choice; with an unknown/not-found scan the
   * full-library marker is stripped so an unknown scope never promotes
   * itself into importing everything.
   */
  private _effectiveZoteroSelection(): string[] {
    if (this._zoteroMode !== "sqlite") return [];
    const detected = this._zoteroDetectData;
    const cols = Array.isArray(detected?.collections)
      ? detected.collections
      : [];
    if (detected?.found && cols.length > 0) {
      const scope = evaluateZoteroImportScope({
        totalPapers: detected.total_papers,
        collections: cols,
        selected: this._zoteroSelected,
      });
      return scope.explicitAll ? ["*"] : [...scope.selectedKeys];
    }
    return this._zoteroSelected.filter((k) => k !== "*");
  }

  private _blockingIssues(): Array<{
    id: string;
    title: string;
    detail: string;
    remediation?: string;
  }> {
    const blockingIds = new Set(["config.corrupt_json", "db.file_locked"]);
    return (this._plan?.category_c_tamper ?? []).filter((it) =>
      blockingIds.has(it.id)
    );
  }

  private _render(): void {
    const { contentEl } = this;
    contentEl.empty();
    const finishing = this._plan.manifest_state?.heavy_cutover_pending === true;
    contentEl.addClass("pf-upgrade-modal");

    // ── Header ──
    const head = contentEl.createDiv({ cls: "pf-upgrade-modal-head" });
    const iconBadge = head.createDiv({ cls: "pf-upgrade-modal-badge" });
    setPfIcon(iconBadge, "layers", 18);
    const titleWrap = head.createDiv({ cls: "pf-upgrade-modal-title-wrap" });
    titleWrap.createEl("h2", {
      cls: "pf-upgrade-modal-title",
      text: t(finishing ? "upgrade_finalize_title" : "upgrade_modal_title"),
    });
    titleWrap.createEl("p", {
      cls: "pf-upgrade-modal-promise",
      text: t(finishing ? "upgrade_finalize_desc" : "upgrade_modal_promise"),
    });

    if (!finishing) {
      const census = this._plan.census as Record<
        string,
        Record<string, number>
      >;
      const summary = this._plan.summary;
      const stats = [
        ["upgrade_metric_workspaces", census?.pf_canonical?.workspaces ?? 0],
        ["upgrade_metric_auto", summary?.auto_count ?? 0],
        [
          "upgrade_metric_salvage",
          Number(summary?.ocr_atoms?.backfill_from_result_json ?? 0) +
            Number(summary?.ocr_atoms?.rebuild_derived_local ?? 0),
        ],
      ] as const;
      const metrics = contentEl.createDiv({
        cls: "pf-upgrade-metrics",
        attr: { "data-pf-testid": "upgrade-metrics" },
      });
      for (const [label, value] of stats) {
        const cell = metrics.createDiv({ cls: "pf-upgrade-metric-cell" });
        cell.createEl("span", {
          cls: "pf-upgrade-metric-val pf-tnum",
          text: String(value),
        });
        cell.createEl("span", {
          cls: "pf-upgrade-metric-label",
          text: t(label),
        });
      }
    }

    // ── Optional Single-Question Blocker Card (only if file locked / corrupt JSON) ──
    const blockers = this._blockingIssues();
    let blockerCardEl: HTMLElement | null = null;
    if (blockers.length > 0) {
      const b = blockers[0];
      blockerCardEl = contentEl.createDiv({
        cls: "pf-upgrade-blocker-card",
        attr: { role: "alert", "data-pf-testid": "upgrade-blocker-card" },
      });
      const bHead = blockerCardEl.createDiv({ cls: "pf-upgrade-blocker-head" });
      const bIcon = bHead.createSpan({ cls: "pf-upgrade-blocker-icon" });
      setPfIcon(bIcon, "alert-triangle", 15);
      bHead.createSpan({ cls: "pf-upgrade-blocker-title", text: b.title });
      blockerCardEl.createEl("p", {
        cls: "pf-upgrade-blocker-detail",
        text: b.remediation || b.detail,
      });
      const bActions = blockerCardEl.createDiv({
        cls: "pf-upgrade-blocker-actions",
      });
      const retryBtn = bActions.createEl("button", {
        cls: "pf-action-btn",
        type: "button",
        text: t("upgrade_recheck_btn"),
        attr: { "data-pf-testid": "upgrade-recheck-btn" },
      });
      retryBtn.addEventListener("click", () => {
        if (retryBtn.disabled) return;
        retryBtn.disabled = true;
        void (async () => {
          try {
            const refreshed = await this._client.vaultUpgradePlan(
              finishing ? { fast: true } : undefined
            );
            if (this._closed) return;
            this._plan = refreshed;
            this._render();
            if (this._blockingIssues().length > 0) {
              const card = this.contentEl.querySelector<HTMLElement>(
                '[data-pf-testid="upgrade-blocker-card"]'
              );
              if (card) {
                card.classList.remove("pf-nudge");
                void card.offsetWidth;
                card.classList.add("pf-nudge");
              }
            }
          } catch (err: unknown) {
            if (this._closed) return;
            pfNotify({ app: this.app }, formatHumanError(err), 6000);
          } finally {
            if (retryBtn.isConnected) retryBtn.disabled = false;
          }
        })();
      });
    }

    // ── Iceberg Progressive Disclosure ──
    const autoItems = finishing ? [] : (this._plan.category_a_auto ?? []);
    if (autoItems.length > 0) {
      const discWrap = contentEl.createDiv({ cls: "pf-upgrade-disclosure" });
      const toggleBtn = discWrap.createEl("button", {
        cls: "pf-upgrade-disclosure-btn",
        type: "button",
        attr: {
          "aria-expanded": this._expanded ? "true" : "false",
          "data-pf-testid": "upgrade-disclosure-toggle",
        },
      });
      const chev = toggleBtn.createSpan({
        cls: this._expanded
          ? "pf-upgrade-chevron is-expanded"
          : "pf-upgrade-chevron",
      });
      setPfIcon(chev, "chevron-right", 14);
      toggleBtn.createSpan({
        text: t("upgrade_disclosure_summary").replace(
          "{count}",
          String(autoItems.length)
        ),
      });

      const drawer = discWrap.createDiv({
        cls: this._expanded
          ? "pf-upgrade-drawer is-expanded"
          : "pf-upgrade-drawer",
        attr: { "data-pf-testid": "upgrade-disclosure-drawer" },
      });
      const drawerInner = drawer.createDiv({ cls: "pf-upgrade-drawer-inner" });
      autoItems.forEach((item, idx) => {
        const row = drawerInner.createDiv({ cls: "pf-upgrade-item-row" });
        row.style.animationDelay = `${Math.min(idx * 28, 140)}ms`;
        const rowHead = row.createDiv({ cls: "pf-upgrade-item-head" });
        const dot = rowHead.createSpan({ cls: "pf-upgrade-item-check" });
        setPfIcon(dot, "check", 13);
        const itemTitle =
          item.id === "storage.move_to_dot_paperforge"
            ? t("upgrade_item_move_title").replace(
                "{dir}",
                String(
                  (item as { legacy_dir?: string }).legacy_dir ||
                    this._plan.provenance?.legacy_engine_dir ||
                    "System/PaperForge"
                )
              )
            : item.title;
        const itemDetail =
          item.id === "storage.move_to_dot_paperforge"
            ? t("upgrade_item_move_detail")
            : item.detail;
        rowHead.createSpan({ cls: "pf-upgrade-item-title", text: itemTitle });
        rowHead.createSpan({
          cls: "pf-upgrade-item-tag",
          text: item.fast_cutover ? t("upgrade_tag_fast") : t("upgrade_tag_bg"),
        });
        row.createEl("div", {
          cls: "pf-upgrade-item-detail",
          text: itemDetail,
        });
      });

      toggleBtn.addEventListener("click", () => {
        this._expanded = !this._expanded;
        toggleBtn.setAttribute(
          "aria-expanded",
          this._expanded ? "true" : "false"
        );
        chev.classList.toggle("is-expanded", this._expanded);
        drawer.classList.toggle("is-expanded", this._expanded);
      });
    }

    // ── Non-blocking Category-B Follow-up Items (e.g., .env migration, Chroma rebuild, Skill Hub) ──
    const followups = finishing ? [] : (this._plan.category_b_reconfig ?? []);
    if (followups.length > 0) {
      const fuWrap = contentEl.createDiv({
        cls: "pf-upgrade-followup",
        attr: { "data-pf-testid": "upgrade-followup-list" },
      });
      fuWrap.createDiv({
        cls: "pf-upgrade-followup-heading",
        text: t("upgrade_followup_heading").replace(
          "{count}",
          String(followups.length)
        ),
      });
      for (const item of followups) {
        const row = fuWrap.createDiv({ cls: "pf-upgrade-followup-row" });
        const rowHead = row.createDiv({ cls: "pf-upgrade-item-head" });
        rowHead.createSpan({
          cls: "pf-upgrade-item-title",
          text: item.title,
        });
        rowHead.createSpan({
          cls:
            item.impact === "experience_critical"
              ? "pf-upgrade-item-tag is-critical"
              : "pf-upgrade-item-tag",
          text:
            item.impact === "experience_critical"
              ? t("upgrade_tag_critical")
              : t("upgrade_tag_minor"),
        });
        const detailText = item.remediation
          ? `${item.detail} ${item.remediation}`
          : item.detail;
        if (detailText) {
          row.createDiv({
            cls: "pf-upgrade-followup-detail",
            text: detailText,
          });
        }
      }
    }

    // ── Veteran Zotero Source Mode & Folder Scope Confirmation ──
    if (!finishing && this._callbacks.zoteroContext) {
      this._zoteroSectionEl = contentEl.createDiv({
        cls: "pf-upgrade-zotero-section",
        attr: { "data-pf-testid": "upgrade-zotero-section" },
      });
      this._renderZoteroSection();
    } else {
      this._zoteroSectionEl = null;
    }

    const legacyEngineDir = resolveLegacyEngineDir(this._plan);
    this._legacyIndexedCount = finishing
      ? 0
      : countLegacyIndexedFiles(this.app, legacyEngineDir);
    const isHeavyVault =
      Boolean(this._plan?.provenance?.is_heavy_cutover) ||
      this._legacyIndexedCount >= HEAVY_LEGACY_INDEXED_FILE_THRESHOLD;
    if (!finishing && isHeavyVault) {
      const heavyDisplayCount = Math.max(
        this._legacyIndexedCount,
        Number(this._plan?.provenance?.heavy_dir_entries ?? 0)
      );
      contentEl.createDiv({
        cls: "pf-upgrade-heavy-notice",
        attr: { "data-pf-testid": "upgrade-heavy-vault-notice" },
        text: t("upgrade_heavy_vault_notice").replace(
          "{count}",
          String(heavyDisplayCount || 50)
        ),
      });
    }

    // ── Status Feedback Slot ──
    const statusSlot = contentEl.createDiv({
      cls: "pf-upgrade-status-slot",
      attr: { "aria-live": "polite", "data-pf-testid": "upgrade-status-slot" },
    });
    this._statusSlotEl = statusSlot;

    // ── Footer Actions (Single Primary CTA discipline) ──
    const footer = contentEl.createDiv({ cls: "pf-upgrade-modal-footer" });
    const deferBtn = footer.createEl("button", {
      cls: "pf-action-btn pf-action-btn--secondary",
      type: "button",
      text: t("upgrade_btn_defer"),
      attr: { "data-pf-testid": "upgrade-defer-btn" },
    });
    deferBtn.addEventListener("click", () => {
      if (this._busy) return;
      this._callbacks.onDismissForSession?.();
      this.close();
    });

    const applyBtn = footer.createEl("button", {
      cls: "paperforge-contextual-btn primary pf-upgrade-primary-btn",
      type: "button",
      text: t(finishing ? "upgrade_finalize_btn" : "upgrade_btn_apply"),
      attr: { "data-pf-testid": "upgrade-apply-btn" },
    });
    applyBtn.addEventListener("click", () => {
      if (this._busy) return;
      if (this._blockingIssues().length > 0) {
        blockerCardEl?.classList.remove("pf-nudge");
        // Force reflow when re-triggering shake
        void blockerCardEl?.offsetWidth;
        blockerCardEl?.classList.add("pf-nudge");
        return;
      }
      void this._executeFastCutover(applyBtn, deferBtn, statusSlot);
    });
  }

  private _renderZoteroSection(): void {
    const el = this._zoteroSectionEl;
    const zctx = this._callbacks.zoteroContext;
    if (!el || !zctx) return;
    el.empty();

    el.createDiv({
      cls: "pf-upgrade-zotero-heading",
      text: t("upgrade_zotero_heading"),
    });

    if (zctx.hasManualBbtExports || zctx.currentSourceMode === "bbt") {
      el.createEl("p", {
        cls: "pf-upgrade-zotero-desc",
        text: t("upgrade_zotero_bbt_hint"),
      });
    }

    const modesEl = el.createDiv({ cls: "pf-upgrade-zotero-modes" });
    const addModeCard = (
      mode: "sqlite" | "bbt",
      title: string,
      desc: string,
      testid: string
    ) => {
      const card = modesEl.createEl("label", {
        cls:
          this._zoteroMode === mode
            ? "pf-upgrade-zotero-mode-card is-selected"
            : "pf-upgrade-zotero-mode-card",
      });
      const radio = card.createEl("input", {
        type: "radio",
        attr: {
          name: "pf-upgrade-zotero-mode",
          value: mode,
          "data-pf-testid": testid,
        },
      }) as HTMLInputElement;
      radio.checked = this._zoteroMode === mode;
      radio.addEventListener("change", () => {
        if (!radio.checked || this._busy) return;
        this._zoteroMode = mode;
        this._statusSlotEl?.empty();
        this._renderZoteroSection();
      });
      const copy = card.createDiv({ cls: "pf-upgrade-zotero-mode-copy" });
      copy.createSpan({ cls: "pf-upgrade-zotero-mode-title", text: title });
      copy.createSpan({ cls: "pf-upgrade-zotero-mode-sub", text: desc });
    };

    addModeCard(
      "sqlite",
      t("upgrade_zotero_sqlite_title"),
      t("upgrade_zotero_sqlite_desc"),
      "upgrade-zotero-mode-sqlite"
    );
    addModeCard(
      "bbt",
      t("upgrade_zotero_bbt_title"),
      t("upgrade_zotero_bbt_desc"),
      "upgrade-zotero-mode-bbt"
    );

    if (this._zoteroMode === "bbt") {
      el.createDiv({
        cls: "pf-upgrade-zotero-hint",
        text: t("upgrade_zotero_bbt_active_hint"),
      });
      return;
    }

    if (this._zoteroDetectLoading) {
      el.createDiv({
        cls: "pf-upgrade-zotero-hint",
        text: t("upgrade_zotero_detecting"),
      });
      return;
    }

    const detected = this._zoteroDetectData;
    const cols = Array.isArray(detected?.collections)
      ? detected.collections
      : [];
    if (!detected?.found || cols.length === 0) {
      if (detected !== null) {
        el.createDiv({
          cls: "pf-upgrade-zotero-hint",
          text: t("upgrade_zotero_not_found_hint"),
        });
      }
      return;
    }

    const topCols = cols.filter((c) => c.top_level !== false);
    const displayCols = topCols.length > 0 ? topCols : cols;
    const scopeEval = evaluateZoteroImportScope({
      totalPapers: detected.total_papers,
      collections: cols,
      selected: this._zoteroSelected,
    });

    if (
      this._zoteroPreselection?.mode === "matched_legacy" &&
      !scopeEval.requiresFolderChoice
    ) {
      el.createDiv({
        cls: "pf-upgrade-zotero-hint is-ok",
        text: t("upgrade_zotero_matched_hint").replace(
          "{names}",
          this._zoteroPreselection.matchedNames.join("、")
        ),
      });
    } else if (scopeEval.requiresFolderChoice) {
      el.createDiv({
        cls: "pf-upgrade-zotero-hint is-warn",
        text: t("upgrade_zotero_pick_hint"),
      });
    }

    const toolbar = el.createDiv({ cls: "pf-upgrade-zotero-toolbar" });
    const summaryText = scopeEval.explicitAll
      ? t("upgrade_zotero_scope_all").replace(
          "{count}",
          String(scopeEval.estimatedPapers)
        )
      : scopeEval.selectedKeys.length > 0
        ? t("upgrade_zotero_scope_cols")
            .replace("{folders}", String(scopeEval.selectedKeys.length))
            .replace("{count}", String(scopeEval.estimatedPapers))
        : t("upgrade_zotero_scope_pick");
    toolbar.createSpan({
      cls: scopeEval.requiresFolderChoice
        ? "pf-upgrade-zotero-hint is-warn"
        : "pf-upgrade-zotero-hint is-ok",
      text: summaryText,
    });

    const btns = toolbar.createDiv({ cls: "pf-upgrade-zotero-toolbar-btns" });
    const selectAllBtn = btns.createEl("button", {
      cls: "pf-action-btn pf-upgrade-zotero-mini-btn",
      type: "button",
      text: t("upgrade_zotero_select_all"),
      attr: { "data-pf-testid": "upgrade-zotero-select-all" },
    });
    selectAllBtn.addEventListener("click", () => {
      if (this._busy) return;
      this._zoteroSelected = displayCols.map((c) => c.key);
      this._statusSlotEl?.empty();
      this._renderZoteroSection();
    });
    const clearBtn = btns.createEl("button", {
      cls: "pf-action-btn pf-upgrade-zotero-mini-btn",
      type: "button",
      text: t("upgrade_zotero_clear"),
      attr: { "data-pf-testid": "upgrade-zotero-clear" },
    });
    clearBtn.addEventListener("click", () => {
      if (this._busy) return;
      this._zoteroSelected = [];
      this._statusSlotEl?.empty();
      this._renderZoteroSection();
    });

    const listEl = el.createDiv({ cls: "pf-upgrade-zotero-list" });
    const pickedSet = new Set(scopeEval.selectedKeys);
    for (const col of displayCols) {
      const row = listEl.createEl("label", {
        cls: "pf-upgrade-zotero-col-row",
      });
      const cb = row.createEl("input", {
        type: "checkbox",
        attr: { "data-pf-testid": `upgrade-zotero-col-${col.key}` },
      }) as HTMLInputElement;
      cb.checked = pickedSet.has(col.key);
      cb.disabled = scopeEval.explicitAll;
      cb.addEventListener("change", () => {
        if (this._busy) return;
        const cur = new Set(this._zoteroSelected.filter((k) => k !== "*"));
        if (cb.checked) cur.add(col.key);
        else cur.delete(col.key);
        this._zoteroSelected = Array.from(cur);
        this._statusSlotEl?.empty();
        this._renderZoteroSection();
      });
      row.createSpan({ text: col.name });
      if (typeof col.item_count === "number") {
        row.createSpan({
          cls: "pf-upgrade-zotero-col-count",
          text: String(col.item_count),
        });
      }
    }

    const allRow = el.createEl("label", { cls: "pf-upgrade-zotero-all-row" });
    const allCb = allRow.createEl("input", {
      type: "checkbox",
      attr: { "data-pf-testid": "upgrade-zotero-all" },
    }) as HTMLInputElement;
    allCb.checked = scopeEval.explicitAll;
    allCb.addEventListener("change", () => {
      if (this._busy) return;
      this._zoteroSelected = allCb.checked ? ["*"] : [];
      this._statusSlotEl?.empty();
      this._renderZoteroSection();
    });
    allRow.createSpan({
      text: t("upgrade_zotero_all_label").replace(
        "{count}",
        String(detected.total_papers)
      ),
    });
  }

  private async _executeFastCutover(
    applyBtn: HTMLButtonElement,
    deferBtn: HTMLButtonElement,
    statusSlot: HTMLElement
  ): Promise<void> {
    const gen = this._runGeneration;
    const finishing = this._plan.manifest_state?.heavy_cutover_pending === true;
    const zctx = finishing ? undefined : this._callbacks.zoteroContext;
    const applyLabel = finishing
      ? t("upgrade_finalize_btn")
      : t("upgrade_btn_apply");

    // Zotero scan gate: a still-loading or failed scan, or no explicit
    // choice, must never be promoted into a full-library scope.
    if (zctx && this._zoteroMode === "sqlite" && !this._zoteroCommitted) {
      this._busy = true;
      applyBtn.disabled = true;
      deferBtn.disabled = true;
      applyBtn.setText(t("upgrade_btn_applying"));
      if (this._zoteroDetectLoading && this._zoteroDetectPromise) {
        statusSlot.empty();
        statusSlot.createDiv({
          cls: "pf-upgrade-progress-hint",
          attr: { "data-pf-testid": "upgrade-zotero-scan-msg" },
          text: t("upgrade_zotero_scan_pending"),
        });
        try {
          await this._zoteroDetectPromise;
        } catch {
          // A failed scan surfaces through _zoteroDetectFailed below.
        }
        if (this._isStale(gen)) return;
      }
      if (this._zoteroDetectFailed) {
        this._resetRunButtons(applyBtn, deferBtn, applyLabel);
        statusSlot.empty();
        statusSlot.createDiv({
          cls: "pf-upgrade-error-msg",
          attr: { "data-pf-testid": "upgrade-zotero-scan-msg" },
          text: t("upgrade_zotero_scan_failed"),
        });
        void this._loadZoteroCollections();
        return;
      }
      if (
        this._zoteroDetectData?.found &&
        Array.isArray(this._zoteroDetectData.collections) &&
        this._zoteroDetectData.collections.length > 0
      ) {
        const scopeCheck = evaluateZoteroImportScope({
          totalPapers: this._zoteroDetectData.total_papers,
          collections: this._zoteroDetectData.collections,
          selected: this._zoteroSelected,
        });
        if (scopeCheck.requiresFolderChoice) {
          this._resetRunButtons(applyBtn, deferBtn, applyLabel);
          statusSlot.empty();
          statusSlot.createDiv({
            cls: "pf-upgrade-error-msg",
            attr: { "data-pf-testid": "upgrade-zotero-guard-msg" },
            text: t("upgrade_zotero_pick_required"),
          });
          return;
        }
      }
    }

    this._busy = true;
    applyBtn.disabled = true;
    deferBtn.disabled = true;
    applyBtn.setText(t("upgrade_btn_applying"));
    statusSlot.empty();
    const isHeavyVault =
      Boolean(this._plan?.provenance?.is_heavy_cutover) ||
      this._legacyIndexedCount >= HEAVY_LEGACY_INDEXED_FILE_THRESHOLD;
    // A finishing modal means the base cutover already committed in an
    // earlier session; retry must only rerun the heavy finalize.
    if (finishing) this._baseApplied = true;

    const progressWrap = statusSlot.createDiv({
      cls: "pf-upgrade-progress-wrap",
      attr: { "data-pf-testid": "upgrade-progress-wrap" },
    });
    const progressHeader = progressWrap.createDiv({
      cls: "pf-upgrade-progress-header",
    });
    const stageLabelEl = progressHeader.createSpan({
      cls: "pf-upgrade-progress-stage",
      text: t(
        finishing ? "upgrade_finalize_progress" : "upgrade_progress_phase1"
      ),
      attr: { "data-pf-testid": "upgrade-progress-stage" },
    });
    const elapsedEl = progressHeader.createSpan({
      cls: "pf-upgrade-progress-elapsed",
      text: "0:00",
      attr: { "data-pf-testid": "upgrade-progress-elapsed" },
    });
    progressWrap.createDiv({
      cls: "pf-upgrade-progress-hint",
      text: isHeavyVault
        ? t("upgrade_progress_heavy_hint")
        : t("upgrade_progress_wait_hint"),
    });

    const startedAt = Date.now();
    this._clearProgressTimer();
    this._progressTimer = setInterval(() => {
      if (this._isStale(gen)) {
        this._clearProgressTimer();
        return;
      }
      const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
      const mm = Math.floor(sec / 60);
      const ss = String(sec % 60).padStart(2, "0");
      elapsedEl.setText(mm + ":" + ss);
    }, 600);

    const setStage = (key: string): void => {
      if (!this._isStale(gen)) stageLabelEl.setText(t(key));
    };
    const legacyEngineDir = resolveLegacyEngineDir(this._plan);

    try {
      if (finishing) {
        await this._finishHeavyCutover(legacyEngineDir, gen, setStage);
        return;
      }

      if (!this._baseApplied) {
        const applyOpts: {
          fastCutover: true;
          deferHeavyDirs?: boolean;
          zoteroSourceMode?: "sqlite" | "bbt";
          zoteroSelectedCollections?: string[];
          zoteroDataDir?: string;
        } = {
          fastCutover: true,
          ...(isHeavyVault ? { deferHeavyDirs: true } : {}),
        };
        if (zctx) {
          applyOpts.zoteroSourceMode = this._zoteroMode;
          applyOpts.zoteroSelectedCollections =
            this._effectiveZoteroSelection();
          const zDir = (
            this._zoteroDetectData?.zotero_dir ||
            zctx.zoteroDataDir ||
            ""
          ).trim();
          if (zDir) {
            applyOpts.zoteroDataDir = zDir;
          }
        }
        const res = await this._client.vaultUpgradeApply(applyOpts);
        if (this._isStale(gen)) return;
        if (!res?.applied || (res.errors && res.errors.length > 0)) {
          const msg =
            res?.errors?.map((e) => formatHumanError(e.error)).join("; ") ||
            t("upgrade_err_incomplete");
          this._failRun(statusSlot, applyBtn, deferBtn, msg);
          return;
        }
        this._baseApplied = true;
      }

      setStage("upgrade_progress_phase2");
      if (zctx && !this._zoteroCommitted) {
        await zctx.onCommitZoteroConfig({
          zoteroSourceMode: this._zoteroMode,
          zoteroSelectedCollections: this._effectiveZoteroSelection(),
          zoteroDataDir:
            this._zoteroDetectData?.zotero_dir || zctx.zoteroDataDir,
        });
        if (this._isStale(gen)) return;
        this._zoteroCommitted = true;
      }
      if (this._isStale(gen)) return;

      if (isHeavyVault) {
        setStage("upgrade_progress_heavy_reload");
        await this._finishHeavyCutover(legacyEngineDir, gen, setStage);
        return;
      }

      setStage("upgrade_progress_phase3");
      if (!this._healSettled) {
        const sub = await this._client
          .daemonSubmitJob("upgrade.heal", { backfillOcr: true })
          .catch(() => ({ accepted: false }));
        if (this._isStale(gen)) return;
        if (sub?.accepted === true) {
          this._healSubmitted = true;
        } else {
          // The background handoff was refused, so the direct heal must
          // finish and validate here before any success is shown or any
          // sync is triggered by onUpgraded.
          setStage("upgrade_progress_heal_direct");
          let healRes: unknown;
          try {
            healRes = await this._client.vaultUpgradeHeal({
              backfillOcr: true,
            });
          } catch {
            if (this._isStale(gen)) return;
            this._failRun(
              statusSlot,
              applyBtn,
              deferBtn,
              t("upgrade_status_base_done_retry_remaining") +
                " " +
                t("upgrade_err_heal_failed")
            );
            return;
          }
          if (this._isStale(gen)) return;
          const healed =
            healRes !== null &&
            typeof healRes === "object" &&
            "processed_workspaces" in healRes &&
            typeof healRes.processed_workspaces === "number";
          if (!healed) {
            this._failRun(
              statusSlot,
              applyBtn,
              deferBtn,
              t("upgrade_status_base_done_retry_remaining") +
                " " +
                t("upgrade_err_heal_failed")
            );
            return;
          }
          this._healSubmitted = false;
        }
        this._healSettled = true;
      }
      if (this._isStale(gen)) return;

      this._clearProgressTimer();
      statusSlot.empty();
      const doneRow = statusSlot.createDiv({
        cls: "pf-upgrade-done-row",
        attr: { "data-pf-testid": "upgrade-done-row" },
      });
      const checkBadge = doneRow.createSpan({ cls: "pf-upgrade-done-icon" });
      setPfIcon(checkBadge, "check", 15);
      doneRow.createSpan({
        text: this._healSubmitted
          ? t("upgrade_status_done") + " " + t("upgrade_progress_heal_hint")
          : t("upgrade_status_done_direct"),
      });

      await this._callbacks.onUpgraded?.({
        healSubmitted: this._healSubmitted,
      });
      if (this._isStale(gen)) return;
      pfNotify(
        { app: this.app },
        this._healSubmitted
          ? t("upgrade_notice_done")
          : t("upgrade_notice_done_direct")
      );
      this._closeOnce(gen);
    } catch (err: unknown) {
      if (this._isStale(gen)) return;
      const keyed = err instanceof Error ? err.message : "";
      const msg = /^upgrade_[a-z_]+$/.test(keyed)
        ? t(keyed)
        : this._baseApplied
          ? t("upgrade_status_base_done_retry_remaining")
          : formatHumanError(err, "upgrade_err_incomplete");
      this._failRun(statusSlot, applyBtn, deferBtn, msg);
    }
  }

  private async _finishHeavyCutover(
    legacyEngineDir: string | null,
    gen: number,
    setStage?: (key: string) => void
  ): Promise<void> {
    const stage = (key: string): void => {
      setStage?.(key);
    };

    stage("upgrade_progress_saving_settings");
    // onBeforeHeavyReload persists settings (system_dir) in main; it must
    // stay idempotent because a retry after a later failure runs it again.
    // Bound the wait: if saving stalls or fails, stop before touching the
    // cache or arming any folder move.
    const saved = await settleWithin(
      (async () => {
        await this._callbacks.onBeforeHeavyReload?.();
      })(),
      HEAVY_SAVE_TIMEOUT_MS
    );
    if (this._isStale(gen)) return;
    if (saved.timedOut || saved.failed) {
      throw new Error("upgrade_heavy_save_failed");
    }

    stage("upgrade_progress_clearing_cache");
    const cache = await clearCurrentVaultIndexedDbCache(
      this.app,
      HEAVY_CACHE_CLEAR_TIMEOUT_MS
    );
    if (this._isStale(gen)) return;
    if (!cache.complete) {
      throw new Error("upgrade_heavy_cache_failed");
    }

    const adapter = this.app.vault.adapter;
    const vaultBase =
      adapter && "basePath" in adapter && typeof adapter.basePath === "string"
        ? adapter.basePath
        : undefined;
    if (
      vaultBase &&
      typeof process !== "undefined" &&
      process.execPath.toLowerCase().includes("obsidian") &&
      typeof this._client.vaultUpgradeFinalizeOnParentExit === "function"
    ) {
      stage("upgrade_progress_arming_helper");
      // The helper waits for this process to exit before moving anything.
      // After an unsuccessful arm, a retry inside that wait window must
      // not spawn a second helper; the window stays open and reports why.
      if (Date.now() - this._lastHelperArmAt < HELPER_ARM_COOLDOWN_MS) {
        throw new Error("upgrade_heavy_helper_timeout");
      }
      this._lastHelperArmAt = Date.now();
      const armed = await settleWithin(
        this._client.vaultUpgradeFinalizeOnParentExit({
          legacyDir: legacyEngineDir ?? undefined,
          parentPid: process.pid,
          relaunchExe: process.execPath,
          relaunchUri: "obsidian://open?path=" + encodeURIComponent(vaultBase),
        }),
        HEAVY_ARM_TIMEOUT_MS
      );
      if (this._isStale(gen)) return;
      if (armed.timedOut) {
        // Do not fall through to a direct move or a close: the helper may
        // still arm late, and acting on that late reply could double-close
        // or double-move. The window stays open for a safe retry.
        throw new Error("upgrade_heavy_helper_timeout");
      }
      if (armed.failed) {
        throw new Error("upgrade_heavy_helper_unavailable");
      }
      const armRes = armed.value;
      if (armRes?.ok && armRes.armed) {
        stage("upgrade_progress_reopening");
        if (!this._closeOnce(gen)) return;
        // Settings can be a separate window. Close the vault workspace,
        // not the Settings popout that happened to render this modal.
        const vaultWindow =
          this.app.workspace?.containerEl?.ownerDocument.defaultView;
        (vaultWindow ?? window).close();
        return;
      }
      // Desktop refusal: never direct-move tens of thousands of files
      // while Obsidian is still open. Stop with the window open; the
      // cooldown above also prevents a duplicate helper on fast retry.
      throw new Error("upgrade_heavy_helper_unavailable");
    }

    stage("upgrade_progress_moving_folders");
    const result = await this._client.vaultUpgradeFinalizeHeavyCutover(
      legacyEngineDir ?? undefined
    );
    if (this._isStale(gen)) return;
    if (!result?.ok) throw new Error("upgrade_err_incomplete");
    stage("upgrade_progress_reopening");
    if (!this._closeOnce(gen)) return;
    triggerObsidianReload(this.app);
  }
}

/**
 * Render a calm, non-blocking inline upgrade banner when plan.provenance.needs_upgrade is true.
 * Returns true if rendered, false if hidden (fresh_or_foreign / standard_current / dismissed).
 */
export function renderUpgradeAvailableBanner(
  hostEl: HTMLElement,
  plan: VaultUpgradePlanDto | null | undefined,
  opts: {
    dismissed?: boolean;
    onOpenModal: () => void;
    onDismiss: () => void;
  }
): boolean {
  if (!plan || !plan.provenance?.needs_upgrade || opts.dismissed) {
    return false;
  }
  const banner = hostEl.createDiv({
    cls: "pf-upgrade-banner",
    attr: { "data-pf-testid": "vault-upgrade-banner" },
  });
  const left = banner.createDiv({ cls: "pf-upgrade-banner-main" });
  const iconSpan = left.createSpan({ cls: "pf-upgrade-banner-icon" });
  setPfIcon(iconSpan, "layers", 15);
  const copy = left.createDiv({ cls: "pf-upgrade-banner-copy" });
  copy.createEl("div", {
    cls: "pf-upgrade-banner-title",
    text: t("upgrade_banner_title"),
  });
  copy.createEl("div", {
    cls: "pf-upgrade-banner-desc",
    text: t("upgrade_banner_desc"),
  });

  const actions = banner.createDiv({ cls: "pf-upgrade-banner-actions" });
  const openBtn = actions.createEl("button", {
    cls: "pf-action-btn pf-upgrade-banner-btn",
    type: "button",
    text: t("upgrade_banner_open"),
    attr: { "data-pf-testid": "vault-upgrade-banner-open" },
  });
  openBtn.addEventListener("click", opts.onOpenModal);

  const dismissBtn = createPfIconBtn(actions, {
    icon: "x",
    label: t("upgrade_banner_dismiss"),
    size: 13,
    cls: "pf-upgrade-banner-dismiss",
    testid: "vault-upgrade-banner-dismiss",
  });
  dismissBtn.addEventListener("click", opts.onDismiss);
  return true;
}

/**
 * Deferred Post-Upgrade Storage Cleanup & Time-Machine Rollback section for Settings.
 */
export function renderStorageMigrationMaintenanceSection(
  containerEl: HTMLElement,
  app: App,
  client: PaperForgeClient,
  plan: VaultUpgradePlanDto | null,
  onUpdated: () => void,
  onOpenUpgrade?: () => void
): void {
  if (!plan) return;
  const visibleCandidates = (plan.cleanup_candidates ?? []).filter(
    (c: VaultCleanupCandidateDto) =>
      !String(c.id ?? "").startsWith("cleanup.ocr_page_cache:")
  );
  const hasCandidates = visibleCandidates.length > 0;
  const canRollback = plan.rollback_available === true;
  const needsUpgrade = plan.provenance?.needs_upgrade === true;
  if (!hasCandidates && !canRollback && !needsUpgrade) return;

  const section = containerEl.createDiv({
    cls: "pf-upgrade-maint-section",
    attr: { "data-pf-testid": "storage-migration-maintenance" },
  });
  section.createEl("h3", {
    cls: "pf-upgrade-maint-heading",
    text: t("upgrade_maint_heading"),
  });

  if (needsUpgrade) {
    section.createEl("p", {
      cls: "setting-item-description",
      text: t("upgrade_maint_pending_upgrade_desc"),
    });
    if (onOpenUpgrade) {
      const openUpgradeBtn = section.createEl("button", {
        cls: "pf-action-btn mod-cta",
        type: "button",
        text: t("upgrade_maint_open_upgrade_btn"),
        attr: { "data-pf-testid": "maint-open-upgrade-btn" },
      });
      openUpgradeBtn.addEventListener("click", onOpenUpgrade);
    }
    return;
  }

  section.createEl("p", {
    cls: "setting-item-description",
    text: t("upgrade_maint_desc"),
  });

  if (hasCandidates) {
    const selected = new Set<string>(
      visibleCandidates.map((c: VaultCleanupCandidateDto) => c.id)
    );
    const listEl = section.createDiv({ cls: "pf-upgrade-cleanup-list" });
    const baseBtnLabel = t("upgrade_maint_quarantine_btn");
    let quarantineBtnRef: HTMLButtonElement | null = null;
    const syncQuarantineBtnLabel = () => {
      if (!quarantineBtnRef) return;
      quarantineBtnRef.disabled = selected.size === 0;
      quarantineBtnRef.textContent =
        selected.size > 0 ? `${baseBtnLabel} (${selected.size})` : baseBtnLabel;
    };
    const localizeCandidateReason = (
      cand: VaultCleanupCandidateDto
    ): string => {
      const r = String(cand.reason ?? "").trim();
      if (getActiveLang(app) !== "zh") return r;
      const lower = r.toLowerCase();
      const id = String(cand.id ?? "").toLowerCase();
      if (id === "cleanup.venv_corrupt" || lower.includes("corrupt")) {
        return "损坏的历史运行环境目录（可安全移入回收站）";
      }
      if (
        id.includes("venv") ||
        id.includes("python") ||
        lower.includes("venv") ||
        lower.includes("virtualenv") ||
        lower.includes("python")
      ) {
        return "旧版残留的运行环境文件（可安全移入回收站）";
      }
      if (
        lower.includes("legacy") ||
        lower.includes("obsolete") ||
        lower.includes("deprecated")
      ) {
        return "旧版遗留目录或配置（升级后不再需要）";
      }
      if (
        lower.includes("stale") ||
        lower.includes("orphan") ||
        lower.includes("unused")
      ) {
        return "过期或未被引用的残留缓存（可安全移入回收站）";
      }
      if (
        lower.includes("cache") ||
        lower.includes("temp") ||
        lower.includes("tmp")
      ) {
        return "临时缓存目录（可安全清理）";
      }
      if (lower.includes("backup") || lower.includes("snapshot")) {
        return "旧版升级备份文件（可安全移入回收站）";
      }
      if (lower.includes("duplicate") || lower.includes("redundant")) {
        return "重复的旧版派生文件（可安全移入回收站）";
      }
      return r || "旧版遗留文件（可安全移入回收站）";
    };
    for (const cand of visibleCandidates) {
      const row = listEl.createEl("label", { cls: "pf-upgrade-cleanup-row" });
      const cb = row.createEl("input", {
        type: "checkbox",
        attr: { "data-pf-testid": `cleanup-check-${cand.id}` },
      }) as HTMLInputElement;
      cb.checked = true;
      cb.addEventListener("change", () => {
        if (cb.checked) selected.add(cand.id);
        else selected.delete(cand.id);
        syncQuarantineBtnLabel();
      });
      const info = row.createDiv({ cls: "pf-upgrade-cleanup-info" });
      info.createEl("span", {
        cls: "pf-upgrade-cleanup-reason",
        text: localizeCandidateReason(cand),
      });
      info.createEl("span", {
        cls: "pf-upgrade-cleanup-path",
        text: cand.path,
      });
      row.createEl("span", {
        cls: "pf-upgrade-cleanup-size pf-tnum",
        text: formatBytes(cand.bytes),
      });
    }

    const quarantineBtn = section.createEl("button", {
      cls: "pf-action-btn",
      type: "button",
      text: `${baseBtnLabel} (${selected.size})`,
      attr: { "data-pf-testid": "cleanup-quarantine-btn" },
    });
    quarantineBtnRef = quarantineBtn;
    const statusMsg = section.createDiv({
      cls: "pf-upgrade-maint-status",
      attr: { "aria-live": "polite", "data-pf-testid": "cleanup-status-msg" },
    });
    quarantineBtn.addEventListener("click", () => {
      const ids = [...selected];
      if (!ids.length) return;
      void (async () => {
        quarantineBtn.disabled = true;
        statusMsg.empty();
        try {
          const res = await client.vaultUpgradeApply({
            quarantineOnly: true,
            quarantineIds: ids,
            noRebuildDb: true,
          });
          const errs = Array.isArray(res?.errors) ? res.errors : [];
          const qStep = Array.isArray(res?.executed_steps)
            ? res.executed_steps.find(
                (s) => s && s.step === "quarantine_residuals"
              )
            : undefined;
          const quarantinedCount =
            typeof qStep?.quarantined === "number"
              ? qStep.quarantined
              : res?.applied && errs.length === 0
                ? ids.length
                : 0;

          if (!res || res.applied === false) {
            const firstErr = errs[0]?.error
              ? formatHumanError(errs[0].error)
              : t("upgrade_maint_err_unapplied");
            const msg = t("upgrade_maint_notice_failed").replace(
              "{detail}",
              firstErr
            );
            statusMsg.setText(msg);
            pfNotify({ app }, msg, 8000);
            quarantineBtn.disabled = false;
            return;
          }
          if (errs.length > 0) {
            const firstErr = errs[0]?.error
              ? formatHumanError(errs[0].error)
              : t("upgrade_maint_err_partial_item");
            const msg = t("upgrade_maint_notice_partial")
              .replace("{moved}", String(quarantinedCount))
              .replace("{failed}", String(errs.length))
              .replace("{detail}", firstErr);
            statusMsg.setText(msg);
            pfNotify({ app }, msg, 8000);
            quarantineBtn.disabled = false;
            onUpdated();
            return;
          }
          pfNotify(
            { app },
            t("upgrade_maint_notice_done").replace(
              "{count}",
              String(quarantinedCount)
            )
          );
          onUpdated();
        } catch (err: unknown) {
          const msg = t("upgrade_maint_notice_failed").replace(
            "{detail}",
            formatHumanError(err)
          );
          statusMsg.setText(msg);
          pfNotify({ app }, msg, 8000);
          quarantineBtn.disabled = false;
        }
      })();
    });
  }

  if (canRollback) {
    const rbRow = section.createDiv({ cls: "pf-upgrade-rollback-row" });
    rbRow.createEl("span", {
      cls: "pf-upgrade-rollback-hint",
      text: t("upgrade_maint_rollback_hint"),
    });
    const rbStatusSlot = section.createDiv({
      cls: "pf-upgrade-rollback-status pf-is-hidden",
      attr: { role: "alert", "data-pf-testid": "vault-upgrade-rollback-error" },
    });
    const rbBtn = rbRow.createEl("button", {
      cls: "pf-action-btn pf-action-btn--secondary pf-btn-warn-subtle",
      type: "button",
      text: t("upgrade_maint_rollback_btn"),
      attr: { "data-pf-testid": "vault-upgrade-rollback-btn" },
    });
    const runRollback = () => {
      void (async () => {
        rbBtn.disabled = true;
        rbStatusSlot.empty();
        rbStatusSlot.classList.add("pf-is-hidden");
        try {
          const res = await client.vaultUpgradeRollback();
          if (res.rolled_back) {
            pfNotify({ app }, t("upgrade_maint_rollback_done"));
            onUpdated();
          } else {
            const isZhRb = getActiveLang(app) === "zh";
            const detail =
              res.reason === "unsupported_hybrid_layout_snapshot"
                ? isZhRb
                  ? "此快照不支持自动回滚，当前文献库未被修改。"
                  : "This snapshot does not support automatic rollback. Your library was not modified."
                : (res.reason ?? t("upgrade_maint_rollback_missing"));
            const msg =
              res.reason === "unsupported_hybrid_layout_snapshot"
                ? detail
                : t("upgrade_maint_rollback_unable").replace(
                    "{detail}",
                    detail
                  );
            pfNotify({ app }, msg, 8000);
            rbStatusSlot.classList.remove("pf-is-hidden");
            rbStatusSlot.createSpan({
              cls: "pf-upgrade-error-msg",
              text: msg,
            });
            if (res.reason !== "unsupported_hybrid_layout_snapshot") {
              const retryRbBtn = rbStatusSlot.createEl("button", {
                cls: "pf-action-btn",
                type: "button",
                text: isZhRb ? "重试回滚" : "Retry rollback",
                attr: { "data-pf-testid": "vault-upgrade-rollback-retry-btn" },
              });
              retryRbBtn.addEventListener("click", () => runRollback());
            }
            rbBtn.disabled = false;
          }
        } catch (err: unknown) {
          const isZhRb = getActiveLang(app) === "zh";
          const msg = t("upgrade_maint_rollback_failed").replace(
            "{detail}",
            formatHumanError(err)
          );
          pfNotify({ app }, msg, 8000);
          rbStatusSlot.classList.remove("pf-is-hidden");
          rbStatusSlot.createSpan({
            cls: "pf-upgrade-error-msg",
            text: msg,
          });
          const retryRbBtn = rbStatusSlot.createEl("button", {
            cls: "pf-action-btn",
            type: "button",
            text: isZhRb ? "重试回滚" : "Retry rollback",
            attr: { "data-pf-testid": "vault-upgrade-rollback-retry-btn" },
          });
          retryRbBtn.addEventListener("click", () => runRollback());
          rbBtn.disabled = false;
        }
      })();
    };
    rbBtn.addEventListener("click", () => {
      new PaperForgeConfirmModal(
        app,
        {
          title: t("upgrade_maint_rollback_btn"),
          effectLabel: t("upgrade_maint_rollback_body"),
          confirmLabel: t("upgrade_maint_rollback_confirm"),
          cancelLabel: t("maintenance_confirm_cancel"),
        },
        runRollback
      ).open();
    });
  }
}
