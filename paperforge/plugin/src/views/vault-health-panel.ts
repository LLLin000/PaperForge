/**
 * Unified State-Driven Vault Health Bar & Tab 6 Panel (`FS-2026-008C`).
 *
 * Design discipline (`DESIGN-SYSTEM.md` + `impeccable/craft-floor.md`):
 * - Uses native Settings section rhythm (`.pf-set-section` + `.pf-set-group` +
 *   hairline-divided flat rows). Zero nested cards, zero colored `border-left`
 *   stripes, zero UI emoji — Lucide 1.65px icons only.
 * - Strictly researcher-friendly L3 copy: zero internal repo names, database
 *   filenames, schema/version jargon, or raw tier labels.
 * - Honest errors (`XC-2026-005`): never swallows daemon/RPC failures silently.
 * - Deep scan clicks always preempt an in-flight fast scan via monotonic seq.
 * - Maintenance history rows with a Trash batch ID expose direct 「放回原处」 undo.
 */

import type {
  VaultHealthApplyDto,
  VaultHealthAuditEventDto,
  VaultHealthFindingDto,
  VaultHealthScanDto,
} from "../client/paperforge-client";
import { appendPfIcon, type PfIconName } from "./icons";

export interface VaultHealthHost {
  isZh: boolean;
  getCachedHealth: () => VaultHealthScanDto | null;
  updateCachedHealth?: (next: VaultHealthScanDto) => void;
  getLastError?: () => { code?: string; message: string } | null;
  scanHealth: (mode: "fast" | "deep") => Promise<VaultHealthScanDto | null>;
  applyHealth: (opts: {
    findingIds?: string[];
    checkIds?: string[];
    confirmTier2?: boolean;
  }) => Promise<VaultHealthApplyDto | null>;
  dismissFinding: (
    findingId: string,
    scope: "session" | "until_changed"
  ) => Promise<boolean>;
  getHistory: (limit?: number) => Promise<VaultHealthAuditEventDto[]>;
  restoreTrashBatch?: (
    groupId: string
  ) => Promise<{ ok: boolean; error?: string }>;
  onAfterApply?: () => void;
  onOpenConflicts?: () => void;
  onOpenUpgrade?: () => void;
  notify?: (message: string) => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function mkEl<K extends keyof HTMLElementTagNameMap>(
  parent: HTMLElement,
  tag: K,
  opts?: { cls?: string; text?: string; attr?: Record<string, string> }
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (opts?.cls) node.className = opts.cls;
  if (opts?.text !== undefined) node.textContent = opts.text;
  if (opts?.attr) {
    for (const [k, v] of Object.entries(opts.attr)) {
      node.setAttribute(k, v);
    }
  }
  parent.appendChild(node);
  return node;
}

function formatHealthError(
  err: { code?: string; message: string } | null | undefined,
  isZh: boolean
): string {
  const code = err?.code ?? "";
  const raw = err?.message ?? "";
  if (
    code === "UNKNOWN_OP" ||
    /UNKNOWN_OP|METHOD_NOT_FOUND|unsupported/i.test(raw)
  ) {
    return isZh
      ? "当前后台服务版本较旧，尚未启用新版体检功能。请重载 PaperForge 插件或重启 Obsidian 后重试。"
      : "The running background service is outdated and does not support Library Health yet. Reload the plugin or restart Obsidian, then retry.";
  }
  if (code === "TIMEOUT" || /timeout|timed out/i.test(raw)) {
    return isZh
      ? "体检超时，后台可能正在处理大批量任务，请稍后重试。"
      : "Health check timed out while the background service was busy. Please retry shortly.";
  }
  if (code === "DAEMON_OFFLINE" || /offline|unavailable|ENOENT/i.test(raw)) {
    return isZh
      ? "暂无法连接后台服务，请确认 PaperForge 服务正在运行后重试。"
      : "Unable to reach the background service. Confirm PaperForge is running and retry.";
  }
  const detail = raw.trim();
  if (detail) {
    return isZh
      ? `体检未完成（${detail}），请稍后重试。`
      : `Health check failed (${detail}). Please retry.`;
  }
  return isZh
    ? "体检未完成，暂无法获取文献库状态，请稍后重试。"
    : "Health check could not read library status. Please retry.";
}

function resolveFindingIcon(f: VaultHealthFindingDto): PfIconName {
  if (f.tier === 3) return "alert-triangle";
  if (f.action_kind === "archive_to_trash") return "trash-2";
  if (f.action_kind === "open_resolver") return "wrench";
  if (f.tier === 0) return "sparkles";
  return "check-circle";
}

function resolveOpenAction(
  f: VaultHealthFindingDto,
  host: VaultHealthHost,
  isZh: boolean
): { label: string; run: () => void } | null {
  if (f.action_kind !== "open_resolver") return null;
  if (
    (f.check_id === "ocr.real_pdf_conflict" ||
      f.check_id === "ocr.bundle_upgrade_available") &&
    host.onOpenConflicts
  ) {
    return {
      label: isZh
        ? f.check_id === "ocr.real_pdf_conflict"
          ? "去选择主稿"
          : "前往解析管理"
        : f.check_id === "ocr.real_pdf_conflict"
          ? "Choose primary PDF"
          : "Open parser view",
      run: () => host.onOpenConflicts?.(),
    };
  }
  if (
    (f.check_id === "layout.legacy_engine_dir" ||
      f.check_id === "layout.interrupted_migration") &&
    host.onOpenUpgrade
  ) {
    return {
      label: isZh ? "打开迁移向导" : "Open migration guide",
      run: () => host.onOpenUpgrade?.(),
    };
  }
  return null;
}

/**
 * Calm, non-blocking top health bar rendered only when there is at least one
 * non-dismissed finding that needs attention or offers safe cleanup.
 */
export function renderVaultHealthBar(
  containerEl: HTMLElement,
  host: VaultHealthHost,
  onOpenPanel: () => void
): HTMLElement | null {
  const report = host.getCachedHealth();
  if (!report || !Array.isArray(report.findings)) return null;
  const active = report.findings.filter((f) => f.tier >= 1 && !f.dismissed);
  if (active.length === 0) return null;

  const isZh = host.isZh;
  const bar = mkEl(containerEl, "div", {
    cls: "pf-vh-bar",
    attr: {
      role: "status",
      "aria-live": "polite",
      "data-pf-testid": "vault-health-bar",
    },
  });

  const hasManual = active.some((f) => f.tier === 3);
  if (hasManual) bar.classList.add("is-warn");

  const iconWrap = mkEl(bar, "span", {
    cls: `pf-vh-bar-icon${hasManual ? " is-warn" : ""}`,
  });
  appendPfIcon(iconWrap, hasManual ? "alert-triangle" : "stethoscope", 14);

  const lead = active[0];
  const msg = isZh
    ? active.length === 1
      ? lead.title_zh
      : `体检发现 ${active.length} 项待处理（含「${lead.title_zh}」）`
    : active.length === 1
      ? lead.title_en
      : `${active.length} library health items need attention (including "${lead.title_en}")`;

  mkEl(bar, "span", { cls: "pf-vh-bar-text", text: msg });

  const actions = mkEl(bar, "div", { cls: "pf-vh-bar-actions" });
  const openBtn = mkEl(actions, "button", {
    cls: "pf-set-btn",
    text: isZh ? "查看" : "Review",
    attr: { type: "button", "data-pf-testid": "vault-health-bar-review" },
  });
  openBtn.addEventListener("click", () => onOpenPanel());

  const dismissBtn = mkEl(actions, "button", {
    cls: "pf-set-btn is-ghost",
    text: isZh ? "暂不提醒" : "Dismiss",
    attr: { type: "button", "data-pf-testid": "vault-health-bar-dismiss" },
  });
  dismissBtn.addEventListener("click", () => {
    dismissBtn.disabled = true;
    void Promise.all(
      active.map((f) => host.dismissFinding(f.finding_id, "until_changed"))
    ).finally(() => {
      bar.remove();
    });
  });

  return bar;
}

/**
 * Unified Tab 6 「文献库体检」 section rendered with native Settings grammar
 * (`.pf-set-section` + single `.pf-set-group` with hairline row dividers).
 */
export function renderVaultHealthPanel(
  containerEl: HTMLElement,
  host: VaultHealthHost
): { refresh: (mode?: "fast" | "deep") => Promise<void> } {
  const isZh = host.isZh;
  const section = mkEl(containerEl, "section", {
    cls: "pf-set-section pf-vh-section",
    attr: { "data-pf-testid": "vault-health-panel" },
  });

  // ── Native Settings Section Header ──
  const head = mkEl(section, "div", { cls: "pf-set-section-head pf-vh-head" });
  const titleGroup = mkEl(head, "div", { cls: "pf-vh-title-group" });
  const titleEl = mkEl(titleGroup, "h3", {
    cls: "pf-set-section-title pf-vh-title",
  });
  const titleIcon = mkEl(titleEl, "span", { cls: "pf-vh-title-icon" });
  appendPfIcon(titleIcon, "stethoscope", 14);
  mkEl(titleEl, "span", { text: isZh ? "文献库体检" : "Library Health" });
  const metaEl = mkEl(titleGroup, "span", {
    cls: "pf-set-section-meta pf-tnum pf-vh-meta",
    text: isZh ? "按真实文件状态检查" : "Verified from live disk state",
  });

  const deepBtn = mkEl(head, "button", {
    cls: "pf-set-btn pf-vh-scan-btn",
    attr: { type: "button", "data-pf-testid": "vault-health-deep-scan" },
  }) as HTMLButtonElement;
  const deepBtnIcon = mkEl(deepBtn, "span", { cls: "pf-vh-btn-icon" });
  appendPfIcon(deepBtnIcon, "refresh-cw", 13);
  const deepBtnLabel = mkEl(deepBtn, "span", {
    text: isZh ? "全面体检" : "Full check",
  });

  // ── Single Unified Surface (no nested card boxes!) ──
  const group = mkEl(section, "div", { cls: "pf-set-group pf-vh-group" });
  const body = mkEl(group, "div", { cls: "pf-vh-body" });

  // ── Integrated Collapsible Maintenance History Row ──
  const histWrap = mkEl(group, "details", {
    cls: "pf-vh-history",
    attr: { "data-pf-testid": "vault-health-history" },
  });
  const histSum = mkEl(histWrap, "summary", { cls: "pf-vh-history-summary" });
  const histChev = mkEl(histSum, "span", { cls: "pf-vh-chev" });
  appendPfIcon(histChev, "chevron-right", 13);
  mkEl(histSum, "span", {
    text: isZh ? "最近维护记录" : "Recent maintenance log",
  });
  const histBody = mkEl(histWrap, "div", { cls: "pf-vh-history-body" });

  let scanSeq = 0;
  let activeMode: "fast" | "deep" | null = null;
  let mutating = false;
  let busyFindingId: string | null = null;
  let confirmingId: string | null = null;
  let restoringBatchId: string | null = null;
  let currentReport: VaultHealthScanDto | null = host.getCachedHealth();
  let lastError: { code?: string; message: string } | null = null;
  let historyLoaded = false;
  let lastRenderSig = "";
  let lastRenderedReportRef: VaultHealthScanDto | null = null;

  const removeFindingOptimistically = (findingId: string) => {
    if (!currentReport) return;
    const nextFindings = currentReport.findings.filter(
      (item) => item.finding_id !== findingId
    );
    currentReport = {
      ...currentReport,
      findings: nextFindings,
      counts: {
        tier0: nextFindings.filter((item) => item.tier === 0).length,
        tier1: nextFindings.filter((item) => item.tier === 1).length,
        tier2: nextFindings.filter((item) => item.tier === 2).length,
        tier3: nextFindings.filter((item) => item.tier === 3).length,
        total: nextFindings.length,
        actionable: nextFindings.filter(
          (item) => item.tier >= 1 && !item.dismissed
        ).length,
      },
    };
    host.updateCachedHealth?.(currentReport);
  };

  const updateScanBtn = () => {
    const isBusy = activeMode === "deep" || mutating;
    deepBtn.disabled = isBusy;
    deepBtn.classList.toggle("is-spinning", activeMode !== null);
    deepBtnLabel.textContent =
      activeMode === "deep"
        ? isZh
          ? "检查中…"
          : "Checking…"
        : activeMode === "fast"
          ? isZh
            ? "全面体检"
            : "Full check"
          : isZh
            ? "全面体检"
            : "Full check";
  };

  const renderFindingRow = (parent: HTMLElement, f: VaultHealthFindingDto) => {
    const row = mkEl(parent, "div", {
      cls: `pf-vh-row is-tier-${f.tier}`,
      attr: { "data-pf-testid": `vault-health-card-${f.check_id}` },
    });

    const main = mkEl(row, "div", { cls: "pf-vh-row-main" });
    const lead = mkEl(main, "div", { cls: "pf-vh-row-lead" });
    const iconBox = mkEl(lead, "span", {
      cls: `pf-vh-row-icon is-tier-${f.tier}`,
    });
    appendPfIcon(iconBox, resolveFindingIcon(f), 14);

    const copy = mkEl(lead, "div", { cls: "pf-vh-row-copy" });
    const titleLine = mkEl(copy, "div", { cls: "pf-vh-row-title-line" });
    mkEl(titleLine, "span", {
      cls: "pf-vh-row-title",
      text: isZh ? f.title_zh : f.title_en,
    });
    if (f.affected_count > 0) {
      mkEl(titleLine, "span", {
        cls: "pf-vh-pill pf-tnum",
        text: isZh ? `${f.affected_count} 项` : `${f.affected_count}`,
      });
    }
    const szLabel = formatBytes(f.reclaimable_bytes);
    if (szLabel) {
      mkEl(titleLine, "span", {
        cls: "pf-vh-pill pf-tnum",
        text: isZh ? `约 ${szLabel}` : `~${szLabel}`,
      });
    }
    mkEl(copy, "p", {
      cls: "pf-vh-row-desc",
      text: isZh ? f.summary_zh : f.summary_en,
    });
    if (f.samples.length > 0) {
      mkEl(copy, "div", {
        cls: "pf-vh-samples",
        text: f.samples.slice(0, 4).join(" · "),
      });
    }

    const ctrl = mkEl(main, "div", { cls: "pf-vh-row-ctrl" });
    const openAct = resolveOpenAction(f, host, isZh);

    if (openAct) {
      const btn = mkEl(ctrl, "button", {
        cls: "pf-set-btn",
        text: openAct.label,
        attr: {
          type: "button",
          "data-pf-testid": `vault-health-open-${f.check_id}`,
        },
      });
      btn.addEventListener("click", () => openAct.run());
      return;
    }

    if (f.tier === 3) {
      mkEl(ctrl, "span", {
        cls: "pf-vh-protected-note",
        text: isZh ? "已保护，不会自动修改" : "Protected",
      });
      return;
    }

    if (f.tier === 2 && f.action_kind === "archive_to_trash") {
      if (confirmingId === f.finding_id) {
        const confirmStrip = mkEl(row, "div", {
          cls: "pf-vh-confirm-strip",
          attr: { "data-pf-testid": `vault-health-confirm-${f.check_id}` },
        });
        mkEl(confirmStrip, "span", {
          cls: "pf-vh-confirm-text",
          text: isZh
            ? "移入可恢复回收站，随时可整批放回原处，不会永久删除。"
            : "Moves items to the recoverable Trash so you can restore anytime.",
        });
        const confirmActions = mkEl(confirmStrip, "div", {
          cls: "pf-vh-confirm-actions",
        });
        const isThisBusy = busyFindingId === f.finding_id;
        const cancelBtn = mkEl(confirmActions, "button", {
          cls: "pf-set-btn",
          text: isZh ? "取消" : "Cancel",
          attr: { type: "button" },
        }) as HTMLButtonElement;
        cancelBtn.disabled = isThisBusy;
        const okBtn = mkEl(confirmActions, "button", {
          cls: "pf-set-btn is-primary",
          text: isThisBusy
            ? isZh
              ? "归档中…"
              : "Archiving…"
            : isZh
              ? "确认移入回收站"
              : "Confirm move to Trash",
          attr: {
            type: "button",
            "data-pf-testid": `vault-health-confirm-ok-${f.check_id}`,
          },
        }) as HTMLButtonElement;
        okBtn.disabled = isThisBusy || mutating;
        cancelBtn.addEventListener("click", () => {
          if (mutating) return;
          confirmingId = null;
          renderBody();
        });
        okBtn.addEventListener("click", () => {
          if (mutating) return;
          mutating = true;
          busyFindingId = f.finding_id;
          updateScanBtn();
          renderBody();
          void host
            .applyHealth({
              findingIds: [f.finding_id],
              checkIds: [f.check_id],
              confirmTier2: true,
            })
            .then((res) => {
              confirmingId = null;
              if (
                res?.ok &&
                res.applied.length > 0 &&
                res.failed.length === 0
              ) {
                lastError = null;
                removeFindingOptimistically(f.finding_id);
                host.notify?.(
                  isZh
                    ? "已安全移入可恢复回收站"
                    : "Safely moved to recoverable Trash"
                );
                host.onAfterApply?.();
              } else {
                const err = host.getLastError?.();
                lastError = err ?? null;
                host.notify?.(
                  isZh
                    ? "部分或全部项目未归档，原文件保持安全"
                    : "Some or all items were not archived; originals are safe"
                );
              }
              historyLoaded = false;
              if (histWrap.open) {
                loadHistory();
              }
            })
            .finally(() => {
              mutating = false;
              busyFindingId = null;
              updateScanBtn();
              renderBody();
            });
        });
      } else {
        const btn = mkEl(ctrl, "button", {
          cls: "pf-set-btn",
          text: isZh ? "移入回收站" : "Move to Trash",
          attr: {
            type: "button",
            "data-pf-testid": `vault-health-archive-${f.check_id}`,
          },
        });
        btn.addEventListener("click", () => {
          confirmingId = f.finding_id;
          renderBody();
        });
      }
      return;
    }

    if (
      (f.tier === 1 && f.action_kind === "one_click") ||
      (f.tier === 0 && f.action_kind === "auto_heal")
    ) {
      const isThisBusy = busyFindingId === f.finding_id;
      const btn = mkEl(ctrl, "button", {
        cls: "pf-set-btn",
        text: isThisBusy
          ? isZh
            ? "优化中…"
            : "Optimizing…"
          : isZh
            ? "立即优化"
            : "Optimize",
        attr: {
          type: "button",
          "data-pf-testid": `vault-health-fix-${f.check_id}`,
        },
      }) as HTMLButtonElement;
      btn.disabled = isThisBusy || mutating;
      btn.addEventListener("click", () => {
        if (mutating) return;
        mutating = true;
        busyFindingId = f.finding_id;
        updateScanBtn();
        renderBody();
        void host
          .applyHealth({ findingIds: [f.finding_id], checkIds: [f.check_id] })
          .then((res) => {
            if (res?.ok && res.applied.length > 0 && res.failed.length === 0) {
              lastError = null;
              removeFindingOptimistically(f.finding_id);
              host.notify?.(isZh ? "优化完成" : "Completed");
              host.onAfterApply?.();
            } else {
              lastError = host.getLastError?.() ?? null;
              host.notify?.(
                isZh
                  ? "未完成优化，请查看当前项说明"
                  : "Did not complete; check item details"
              );
            }
            historyLoaded = false;
            if (histWrap.open) {
              loadHistory();
            }
          })
          .finally(() => {
            mutating = false;
            busyFindingId = null;
            updateScanBtn();
            renderBody();
          });
      });
    }
  };

  const renderSummaryBar = (all: VaultHealthFindingDto[]) => {
    const manualCnt = all.filter((f) => f.tier === 3).length;
    const archiveItems = all.filter((f) => f.tier === 2);
    const fixCnt = all.filter((f) => f.tier === 1).length;
    const reclaim = all.reduce(
      (sum, f) => sum + (f.reclaimable_bytes > 0 ? f.reclaimable_bytes : 0),
      0
    );

    const summary = mkEl(body, "div", { cls: "pf-vh-summary" });
    const parts: string[] = [];
    if (manualCnt > 0) {
      parts.push(isZh ? `${manualCnt} 项需确认` : `${manualCnt} to review`);
    }
    if (archiveItems.length > 0) {
      parts.push(
        isZh
          ? `${archiveItems.length} 项可归档`
          : `${archiveItems.length} archivable`
      );
    }
    if (fixCnt > 0) {
      parts.push(isZh ? `${fixCnt} 项可优化` : `${fixCnt} optimizable`);
    }
    const sz = formatBytes(reclaim);
    if (sz) {
      parts.push(isZh ? `约 ${sz} 可释放` : `~${sz} reclaimable`);
    }

    if (parts.length === 0) {
      const icon = mkEl(summary, "span", { cls: "pf-vh-summary-icon is-ok" });
      appendPfIcon(icon, "check-circle", 14);
      mkEl(summary, "span", {
        text: isZh
          ? "未发现异常目录、重复笔记或待修复配置"
          : "No duplicate folders, stray legacy notes, or config issues found",
      });
    } else {
      const dot = mkEl(summary, "span", {
        cls: `pf-set-dot ${manualCnt > 0 ? "is-warn" : "is-idle"}`,
      });
      dot.setAttribute("aria-hidden", "true");
      mkEl(summary, "span", {
        cls: "pf-tnum",
        text: parts.join(" · "),
      });
    }
  };

  const renderBody = (force = false) => {
    const renderSig = `${activeMode ?? ""}|${mutating ? 1 : 0}|${busyFindingId ?? ""}|${confirmingId ?? ""}|${lastError?.code ?? ""}:${lastError?.message ?? ""}`;
    if (
      !force &&
      lastRenderedReportRef === currentReport &&
      lastRenderSig === renderSig &&
      body.childNodes.length > 0
    ) {
      return;
    }
    lastRenderedReportRef = currentReport;
    lastRenderSig = renderSig;

    const frag = document.createDocumentFragment();
    const mountTarget = frag as unknown as HTMLElement;
    const renderErrInto = (parent: HTMLElement) => {
      if (!lastError) return;
      const banner = mkEl(parent, "div", {
        cls: "pf-vh-error",
        attr: {
          role: "alert",
          "data-pf-testid": "vault-health-error",
        },
      });
      const icon = mkEl(banner, "span", { cls: "pf-vh-error-icon" });
      appendPfIcon(icon, "alert-circle", 14);
      mkEl(banner, "span", {
        cls: "pf-vh-error-text",
        text: formatHealthError(lastError, isZh),
      });
      const retryBtn = mkEl(banner, "button", {
        cls: "pf-set-btn",
        text: isZh ? "重试" : "Retry",
        attr: { type: "button", "data-pf-testid": "vault-health-retry" },
      });
      retryBtn.addEventListener("click", () => {
        void refresh("deep");
      });
    };

    renderErrInto(mountTarget);

    if (!currentReport) {
      if (!lastError) {
        const empty = mkEl(mountTarget, "div", { cls: "pf-vh-empty" });
        mkEl(empty, "span", {
          text: isZh
            ? activeMode
              ? "正在检查文献库状态…"
              : "点击「全面体检」检查目录结构、重复笔记、索引与配置。"
            : activeMode
              ? "Checking library status…"
              : 'Click "Full check" to inspect folders, duplicate notes, indexes, and settings.',
        });
      }
      body.replaceChildren(frag);
      return;
    }

    const modeLabel =
      currentReport.mode === "deep"
        ? isZh
          ? "全面体检"
          : "Full check"
        : isZh
          ? "快速检查"
          : "Quick check";
    metaEl.textContent = isZh
      ? `${modeLabel} · ${Math.round(currentReport.elapsed_ms)} ms`
      : `${modeLabel} · ${Math.round(currentReport.elapsed_ms)} ms`;

    const all = currentReport.findings || [];
    if (all.length === 0) {
      const clean = mkEl(mountTarget, "div", { cls: "pf-vh-clean" });
      const icon = mkEl(clean, "span", { cls: "pf-vh-summary-icon is-ok" });
      appendPfIcon(icon, "check-circle", 14);
      mkEl(clean, "span", {
        text: isZh
          ? "文献库状态健康，未发现重复目录、异常旧笔记或待修复项。"
          : "Your library is healthy — no duplicate folders, stray legacy notes, or pending fixes.",
      });
      body.replaceChildren(frag);
      return;
    }

    body.replaceChildren(frag);
    renderSummaryBar(all);
    const listFrag = document.createDocumentFragment();
    const listTarget = listFrag as unknown as HTMLElement;

    const t3 = all.filter((f) => f.tier === 3);
    const t2 = all.filter((f) => f.tier === 2);
    const t1 = all.filter((f) => f.tier === 1);
    const t0 = all.filter((f) => f.tier === 0);

    const groups: Array<{
      label: string;
      items: VaultHealthFindingDto[];
      collapsed?: boolean;
    }> = [
      { label: isZh ? "需要你确认" : "Needs your review", items: t3 },
      {
        label: isZh ? "可安全归档到回收站" : "Safe to archive to Trash",
        items: t2,
      },
      { label: isZh ? "可优化项" : "Recommended improvements", items: t1 },
      {
        label: isZh ? "后台自动维护" : "Auto-maintained silently",
        items: t0,
        collapsed: true,
      },
    ];

    for (const grp of groups) {
      if (grp.items.length === 0) continue;
      if (grp.collapsed) {
        const disc = mkEl(listTarget, "details", { cls: "pf-vh-sub-disc" });
        const sum = mkEl(disc, "summary", { cls: "pf-vh-sub-summary" });
        const chev = mkEl(sum, "span", { cls: "pf-vh-chev" });
        appendPfIcon(chev, "chevron-right", 13);
        mkEl(sum, "span", {
          cls: "pf-tnum",
          text: `${grp.label} (${grp.items.length})`,
        });
        const inner = mkEl(disc, "div", { cls: "pf-vh-list" });
        for (const f of grp.items) renderFindingRow(inner, f);
      } else {
        const list = mkEl(listTarget, "div", { cls: "pf-vh-list" });
        mkEl(list, "div", {
          cls: "pf-vh-subhead pf-tnum",
          text: `${grp.label} · ${grp.items.length}`,
        });
        for (const f of grp.items) renderFindingRow(list, f);
      }
    }
    body.appendChild(listFrag);
  };

  const loadHistory = () => {
    historyLoaded = true;
    histBody.replaceChildren();
    mkEl(histBody, "div", {
      cls: "pf-vh-empty",
      text: isZh ? "加载中…" : "Loading…",
    });
    void host
      .getHistory(30)
      .then((events) => {
        histBody.replaceChildren();
        if (events.length === 0) {
          mkEl(histBody, "div", {
            cls: "pf-vh-empty",
            text: isZh ? "暂无维护记录" : "No maintenance records yet",
          });
          return;
        }
        for (const ev of events) {
          const row = mkEl(histBody, "div", { cls: "pf-vh-hist-row" });
          mkEl(row, "span", {
            cls: "pf-vh-hist-time pf-tnum",
            text: ev.timestamp.slice(0, 19).replace("T", " "),
          });
          mkEl(row, "span", { cls: "pf-vh-hist-msg", text: ev.summary });
          if (
            ev.trash_batch_id &&
            ev.status === "ok" &&
            host.restoreTrashBatch
          ) {
            const bid = ev.trash_batch_id;
            const undoBtn = mkEl(row, "button", {
              cls: "pf-set-btn pf-vh-undo-btn",
              text:
                restoringBatchId === bid
                  ? isZh
                    ? "还原中…"
                    : "Restoring…"
                  : isZh
                    ? "放回原处"
                    : "Restore",
              attr: {
                type: "button",
                "data-pf-testid": `vault-health-undo-${ev.event_id}`,
              },
            }) as HTMLButtonElement;
            undoBtn.disabled = restoringBatchId === bid;
            undoBtn.addEventListener("click", () => {
              if (restoringBatchId || !host.restoreTrashBatch) return;
              restoringBatchId = bid;
              undoBtn.disabled = true;
              undoBtn.textContent = isZh ? "还原中…" : "Restoring…";
              void host
                .restoreTrashBatch(bid)
                .then(async (res) => {
                  restoringBatchId = null;
                  if (res.ok) {
                    host.notify?.(
                      isZh
                        ? "已发起还原，文件正在放回原处"
                        : "Restore started — files are returning to original paths"
                    );
                    host.onAfterApply?.();
                    await refresh("deep");
                  } else {
                    lastError = {
                      message:
                        res.error ||
                        (isZh ? "还原未完成" : "Restore did not complete"),
                    };
                    host.notify?.(
                      isZh
                        ? `还原失败：${lastError.message}`
                        : `Restore failed: ${lastError.message}`
                    );
                    renderBody();
                  }
                })
                .catch((err) => {
                  restoringBatchId = null;
                  lastError = {
                    message: err instanceof Error ? err.message : String(err),
                  };
                  renderBody();
                })
                .finally(() => {
                  loadHistory();
                });
            });
          }
        }
      })
      .catch(() => {
        histBody.replaceChildren();
        mkEl(histBody, "div", {
          cls: "pf-vh-empty",
          text: isZh ? "读取记录失败" : "Unable to load maintenance log",
        });
      });
  };

  histWrap.addEventListener("toggle", () => {
    if (!histWrap.open || historyLoaded) return;
    loadHistory();
  });

  const refresh = async (mode: "fast" | "deep" = "deep") => {
    // Allow user-initiated deep scan to preempt an in-flight fast scan.
    if (activeMode === "deep" && mode === "fast") return;
    const seq = ++scanSeq;
    activeMode = mode;
    updateScanBtn();
    if (!currentReport) renderBody();
    try {
      const next = await host.scanHealth(mode);
      if (seq !== scanSeq) return;
      if (next) {
        currentReport = next;
        lastError = null;
      } else {
        lastError = host.getLastError?.() ?? {
          message: "",
        };
      }
    } catch (err) {
      if (seq !== scanSeq) return;
      lastError = {
        message: err instanceof Error ? err.message : String(err ?? ""),
      };
    } finally {
      if (seq === scanSeq) {
        activeMode = null;
        updateScanBtn();
        renderBody();
      }
    }
  };

  deepBtn.addEventListener("click", () => {
    void refresh("deep");
  });

  updateScanBtn();
  renderBody();
  return { refresh };
}
