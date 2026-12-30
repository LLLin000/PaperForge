/**
 * Unified State-Driven Vault Health Bar & Tab 6 Panel (`FS-2026-008C`).
 *
 * Strictly enforces L3 researcher-friendly copy:
 * - Zero internal repo names, database filenames, schema/version jargon, or
 *   raw tier labels.
 * - Tier 2 archive actions require explicit inline confirmation and move items
 *   exclusively to the recoverable Trash area.
 * - Tier 3 findings are never auto-modified and explain why manual review is needed.
 */

import type {
  VaultHealthApplyDto,
  VaultHealthAuditEventDto,
  VaultHealthFindingDto,
  VaultHealthScanDto,
} from "../client/paperforge-client";

export interface VaultHealthHost {
  isZh: boolean;
  getCachedHealth: () => VaultHealthScanDto | null;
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

/**
 * Collapsible, non-blocking top health bar rendered only when there is at least
 * one non-dismissed finding that needs user attention or offers one-click cleanup.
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

  const lead = active[0];
  const msg = isZh
    ? active.length === 1
      ? lead.title_zh
      : `文献库体检发现 ${active.length} 项待处理事项（含「${lead.title_zh}」）`
    : active.length === 1
      ? lead.title_en
      : `${active.length} library health items need attention (including "${lead.title_en}")`;

  mkEl(bar, "span", { cls: "pf-vh-bar-text", text: msg });

  const actions = mkEl(bar, "div", { cls: "pf-vh-bar-actions" });
  const openBtn = mkEl(actions, "button", {
    cls: "pf-set-btn pf-vh-bar-btn",
    text: isZh ? "去处理" : "Review",
    attr: { type: "button", "data-pf-testid": "vault-health-bar-review" },
  });
  openBtn.addEventListener("click", () => onOpenPanel());

  const dismissBtn = mkEl(actions, "button", {
    cls: "pf-set-btn pf-vh-bar-dismiss",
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
 * Unified Tab 6 「文献库体检」 panel grouping findings into:
 * - 需要你确认 (manual review only)
 * - 可安全归档到回收站 (inline confirmation + recoverable move)
 * - 可一键优化 (low-risk one-click repair)
 * - 已自动静默维护 (collapsed summary)
 */
export function renderVaultHealthPanel(
  containerEl: HTMLElement,
  host: VaultHealthHost
): { refresh: (mode?: "fast" | "deep") => Promise<void> } {
  const isZh = host.isZh;
  const root = mkEl(containerEl, "section", {
    cls: "pf-vh-panel",
    attr: { "data-pf-testid": "vault-health-panel" },
  });

  const header = mkEl(root, "div", { cls: "pf-vh-header" });
  const titleWrap = mkEl(header, "div", { cls: "pf-vh-title-wrap" });
  mkEl(titleWrap, "h3", {
    cls: "pf-vh-title",
    text: isZh ? "文献库体检" : "Library Health",
  });
  const subEl = mkEl(titleWrap, "span", {
    cls: "pf-vh-subtitle",
    text: isZh
      ? "按实际文件状态检查，不依赖版本号判断"
      : "Checks real vault state directly rather than version flags",
  });

  const headBtns = mkEl(header, "div", { cls: "pf-vh-header-actions" });
  const deepBtn = mkEl(headBtns, "button", {
    cls: "pf-set-btn",
    text: isZh ? "全面体检" : "Full check",
    attr: { type: "button", "data-pf-testid": "vault-health-deep-scan" },
  });

  const body = mkEl(root, "div", { cls: "pf-vh-body" });
  const histDisc = mkEl(root, "details", {
    cls: "pf-set-disclosure pf-vh-history",
    attr: { "data-pf-testid": "vault-health-history" },
  });
  mkEl(histDisc, "summary", {
    text: isZh ? "最近维护记录" : "Recent maintenance log",
  });
  const histBody = mkEl(histDisc, "div", { cls: "pf-vh-history-body" });

  let busy = false;
  let confirmingId: string | null = null;
  let currentReport: VaultHealthScanDto | null = host.getCachedHealth();
  let historyLoaded = false;

  const setBusy = (next: boolean) => {
    busy = next;
    deepBtn.disabled = next;
    deepBtn.textContent = next
      ? isZh
        ? "检查中…"
        : "Checking…"
      : isZh
        ? "全面体检"
        : "Full check";
  };

  const renderFindingCard = (
    groupEl: HTMLElement,
    f: VaultHealthFindingDto
  ) => {
    const card = mkEl(groupEl, "div", {
      cls: `pf-vh-card pf-vh-card-tier-${f.tier}`,
      attr: { "data-pf-testid": `vault-health-card-${f.check_id}` },
    });
    const top = mkEl(card, "div", { cls: "pf-vh-card-top" });
    mkEl(top, "span", {
      cls: "pf-vh-card-title",
      text: isZh ? f.title_zh : f.title_en,
    });
    const badges = mkEl(top, "div", { cls: "pf-vh-badges" });
    if (f.affected_count > 0) {
      mkEl(badges, "span", {
        cls: "pf-vh-badge",
        text: isZh ? `${f.affected_count} 项` : `${f.affected_count} items`,
      });
    }
    const szLabel = formatBytes(f.reclaimable_bytes);
    if (szLabel) {
      mkEl(badges, "span", {
        cls: "pf-vh-badge is-space",
        text: isZh ? `约 ${szLabel}` : `~${szLabel}`,
      });
    }
    mkEl(card, "p", {
      cls: "pf-vh-card-desc",
      text: isZh ? f.summary_zh : f.summary_en,
    });
    if (f.samples.length > 0) {
      mkEl(card, "div", {
        cls: "pf-vh-samples",
        text: f.samples.slice(0, 4).join(" · "),
      });
    }

    const ctrl = mkEl(card, "div", { cls: "pf-vh-card-actions" });

    if (f.tier === 3) {
      if (
        f.action_kind === "open_resolver" &&
        f.check_id === "ocr.real_pdf_conflict" &&
        host.onOpenConflicts
      ) {
        const btn = mkEl(ctrl, "button", {
          cls: "pf-set-btn",
          text: isZh ? "去选择主稿附件" : "Choose primary PDF",
          attr: { type: "button" },
        });
        btn.addEventListener("click", () => host.onOpenConflicts?.());
      } else if (
        f.action_kind === "open_resolver" &&
        f.check_id === "layout.interrupted_migration" &&
        host.onOpenUpgrade
      ) {
        const btn = mkEl(ctrl, "button", {
          cls: "pf-set-btn",
          text: isZh ? "打开迁移向导" : "Open migration guide",
          attr: { type: "button" },
        });
        btn.addEventListener("click", () => host.onOpenUpgrade?.());
      } else {
        mkEl(ctrl, "span", {
          cls: "pf-vh-protected-note",
          text: isZh
            ? "已保护，系统不会自动修改这些内容"
            : "Protected — automatic changes are blocked",
        });
      }
      return;
    }

    if (f.tier === 2 && f.action_kind === "archive_to_trash") {
      if (confirmingId === f.finding_id) {
        const warn = mkEl(card, "div", {
          cls: "pf-vh-confirm-bar",
          attr: { "data-pf-testid": `vault-health-confirm-${f.check_id}` },
        });
        mkEl(warn, "span", {
          text: isZh
            ? "将移入可恢复回收站，随时可整批还原，不会永久删除。"
            : "Items will move to the recoverable Trash and can be restored anytime.",
        });
        const cancelBtn = mkEl(warn, "button", {
          cls: "pf-set-btn",
          text: isZh ? "取消" : "Cancel",
          attr: { type: "button" },
        });
        const okBtn = mkEl(warn, "button", {
          cls: "pf-set-btn pf-vh-btn-primary",
          text: isZh ? "确认移入回收站" : "Confirm move to Trash",
          attr: {
            type: "button",
            "data-pf-testid": `vault-health-confirm-ok-${f.check_id}`,
          },
        });
        cancelBtn.addEventListener("click", () => {
          confirmingId = null;
          renderBody();
        });
        okBtn.addEventListener("click", () => {
          if (busy) return;
          setBusy(true);
          void host
            .applyHealth({
              findingIds: [f.finding_id],
              checkIds: [f.check_id],
              confirmTier2: true,
            })
            .then(async (res) => {
              confirmingId = null;
              if (
                res?.ok &&
                res.applied.length > 0 &&
                res.failed.length === 0
              ) {
                host.notify?.(
                  isZh
                    ? "已安全移入可恢复回收站"
                    : "Safely moved to recoverable Trash"
                );
                host.onAfterApply?.();
              } else {
                host.notify?.(
                  isZh
                    ? "部分或全部项目未归档，原文件保持安全"
                    : "Some or all items were not archived; originals are safe"
                );
              }
              currentReport = await host.scanHealth("deep");
              historyLoaded = false;
            })
            .finally(() => {
              setBusy(false);
              renderBody();
            });
        });
      } else {
        const btn = mkEl(ctrl, "button", {
          cls: "pf-set-btn pf-vh-btn-primary",
          text: isZh ? "一键安全归档到回收站" : "Archive safely to Trash",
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

    if (f.tier === 1 && f.action_kind === "one_click") {
      const btn = mkEl(ctrl, "button", {
        cls: "pf-set-btn pf-vh-btn-primary",
        text: isZh ? "一键修复" : "Fix now",
        attr: {
          type: "button",
          "data-pf-testid": `vault-health-fix-${f.check_id}`,
        },
      });
      btn.addEventListener("click", () => {
        if (busy) return;
        setBusy(true);
        void host
          .applyHealth({ findingIds: [f.finding_id], checkIds: [f.check_id] })
          .then(async (res) => {
            if (res?.ok && res.applied.length > 0 && res.failed.length === 0) {
              host.notify?.(isZh ? "修复完成" : "Fix completed");
              host.onAfterApply?.();
            } else {
              host.notify?.(
                isZh
                  ? "未完成修复，请查看当前项说明"
                  : "Fix did not complete; check item details"
              );
            }
            currentReport = await host.scanHealth("deep");
            historyLoaded = false;
          })
          .finally(() => {
            setBusy(false);
            renderBody();
          });
      });
    }
  };

  const renderBody = () => {
    body.replaceChildren();
    if (!currentReport) {
      mkEl(body, "div", {
        cls: "pf-vh-empty",
        text: isZh
          ? "点击「全面体检」检查目录结构、重复笔记、索引与配置健康度。"
          : 'Click "Full check" to inspect folders, duplicate notes, indexes, and settings.',
      });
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
    subEl.textContent = isZh
      ? `${modeLabel} · 用时 ${Math.round(currentReport.elapsed_ms)} ms`
      : `${modeLabel} · ${Math.round(currentReport.elapsed_ms)} ms`;

    const all = currentReport.findings || [];
    if (all.length === 0) {
      mkEl(body, "div", {
        cls: "pf-vh-clean",
        text: isZh
          ? "文献库状态健康，未发现重复目录、异常旧笔记或待修复项。"
          : "Your library is healthy — no duplicate folders, stray legacy notes, or pending fixes.",
      });
      return;
    }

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
      { label: isZh ? "可一键优化" : "One-click improvements", items: t1 },
      {
        label: isZh ? "后台可自动维护" : "Auto-maintained silently",
        items: t0,
        collapsed: true,
      },
    ];

    for (const grp of groups) {
      if (grp.items.length === 0) continue;
      if (grp.collapsed) {
        const disc = mkEl(body, "details", {
          cls: "pf-set-disclosure pf-vh-group-disc",
        });
        mkEl(disc, "summary", { text: `${grp.label} (${grp.items.length})` });
        const inner = mkEl(disc, "div", { cls: "pf-vh-group-items" });
        for (const f of grp.items) renderFindingCard(inner, f);
      } else {
        const sec = mkEl(body, "div", { cls: "pf-vh-group" });
        mkEl(sec, "div", {
          cls: "pf-vh-group-title",
          text: `${grp.label} (${grp.items.length})`,
        });
        for (const f of grp.items) renderFindingCard(sec, f);
      }
    }
  };

  histDisc.addEventListener("toggle", () => {
    if (!histDisc.open || historyLoaded) return;
    historyLoaded = true;
    histBody.replaceChildren();
    mkEl(histBody, "div", {
      cls: "pf-vh-empty",
      text: isZh ? "加载中…" : "Loading…",
    });
    void host.getHistory(30).then((events) => {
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
          cls: "pf-vh-hist-time",
          text: ev.timestamp.slice(0, 19).replace("T", " "),
        });
        mkEl(row, "span", { cls: "pf-vh-hist-msg", text: ev.summary });
      }
    });
  });

  const refresh = async (mode: "fast" | "deep" = "deep") => {
    if (busy) return;
    setBusy(true);
    try {
      const next = await host.scanHealth(mode);
      if (next) currentReport = next;
    } finally {
      setBusy(false);
      renderBody();
    }
  };

  deepBtn.addEventListener("click", () => {
    void refresh("deep");
  });

  renderBody();
  return { refresh };
}
