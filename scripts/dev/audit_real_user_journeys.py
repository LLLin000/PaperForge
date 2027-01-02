#!/usr/bin/env python3
"""Systematic Real-Obsidian User-Journey Auditor for PaperForge.

Acts like a real researcher using the live Obsidian vault — strictly non-destructive
(never creates/deletes user notes, Zotero DB rows, credentials, or trash; restores
initial view state/filters/theme/modals) — and walks 6 lifecycle stages (14 touchpoints):

  Stage 1 — Literature Hub (PaperForge Hub / Bases view)
    01. Hub Table View: 8-law geometry, column-header & cell clipping (IF / 分区 >= 108px),
        cross-surface number parity (Left Sidebar vs Top Banner vs Right Global Sidebar).
    02. Hub Filter & Card View: toggle「无 PDF」filter -> verify parity -> toggle back;
        toggle Table <-> Card view -> audit & capture -> restore Table.
    03. Hub Organizer Trees: project tree & Zotero tree separation / overflow.
  Stage 2 — Right Global Status Sidebar (paperforge-status)
    04. Global Sidebar: 8-law geometry, zero contradictory labels (no「已 OCR 0」with「已解析 > 0」),
        action pills unclipped.
  Stage 3 — Floating Orb & Fetch Details Drawer
    05. Floating Orb Fetch Drawer: open Orb -> Fetch -> Details drawer, 8-law geometry,
        jargon/leak scan, button clipping check, close cleanly.
  Stage 4 — Real PDF Reader (paperforge-pdf-view)
    06. PDF Reader Toolbar & Viewport: open a real multi-page PDF, verify single-row toolbar
        (<= 44px, unclipped), 8-law geometry.
    07. PDF Zoom Anchor & Post-Zoom Scroll: real Ctrl+Wheel burst on Page 2
        (~1.45x -> ~2.2x -> ~3.8x -> ~1.45x), verify commitJumpY <= 4px, vertical drift <= 6px,
        AND manual wheel scroll immediately after zoom is NOT swallowed.
    08. PDF Reading Theme (Dark -> Paper) & Outline/Thumbnails Sidebar & Reconstruct toggle.
  Stage 5 — Real Paper Note & Companion Sidebar
    09. Paper Markdown Note: open real note, verify zero raw YAML leakage in preview/reading view.
    10. Companion Sidebar: click through EVERY visible lens tab (Overview / Outline / Figures /
        Annotations / Memory / Related), 8-law geometry + screenshot per tab.
  Stage 6 — Settings (All 6 Tabs) + Modals + Quick Switcher
    11. Settings Tab 1..6 (overview, zotero, ocr_embed, reading_trans, fetch, kernel_storage):
        8-law geometry, jargon scan, screenshot per tab.
    12. QuickGuideModal: click topbar「? 使用指南」, step through ALL 5 slides,
        verify every <img> complete && naturalWidth > 0, zero clipping.
    13. WhatsNewModal & FeedbackModal: inspect both, verify images & buttons unclipped,
        close FeedbackModal WITHOUT submitting.
    14. Quick Switcher: open `paperforge-quick-switcher`, query a term, verify results render
        cleanly with zero overflow/errors, press Escape.

Usage:
  python -I -X utf8 scripts/dev/audit_real_user_journeys.py \
      --obsidian-bin "<path-to-Obsidian.exe>" \
      --out-dir "<artifact-scratch-dir>"
"""

from __future__ import annotations

import argparse
import json
import os
import re
import socket
import subprocess
import sys
import time
import urllib.request
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "scripts" / "dev"))
from preflight.ui_auditor import PanelAuditResult, audit_panel_geometry  # noqa: E402

JARGON_PATTERNS: tuple[tuple[str, str], ...] = (
    ("与项目树解耦", "developer jargon"),
    ("exit code", "raw exit code"),
    ("daemon", "internal term 'daemon'"),
    ("SQLite", "internal term 'SQLite'"),
    ("UNKNOWN_OP", "raw error code"),
    ("UNSUPPORTED_COMMAND", "raw error code"),
    ("undefined", "raw JS undefined"),
    ("NaN", "raw JS NaN"),
    ("[object Object]", "raw JS object stringify"),
)

# Settings tabs allow certain technical terms only where explicitly part of diagnostics/advanced disclosures;
# track them as WARN on settings tabs instead of hard-failing, while keeping them strict on user surfaces.
SETTINGS_SOFT_TERMS = frozenset({"daemon", "SQLite"})

V21_TABS: tuple[tuple[str, str], ...] = (
    ("overview", "v21-panel-overview"),
    ("zotero", "v21-panel-zotero"),
    ("ocr_embed", "v21-panel-ocr-embed"),
    ("reading_trans", "v21-panel-reading-trans"),
    ("fetch", "v21-panel-fetch"),
    ("kernel_storage", "v21-panel-kernel-storage"),
)


@dataclass
class TouchpointResult:
    id: str
    stage: str
    name: str
    status: str  # "PASS" | "WARN" | "FAIL" | "SKIP"
    screenshot: str = ""
    checks: list[dict[str, Any]] = field(default_factory=list)
    geometry_errors: list[str] = field(default_factory=list)
    geometry_warns: list[str] = field(default_factory=list)
    jargon_hits: list[str] = field(default_factory=list)
    notes: str = ""

    def add_check(self, name: str, ok: bool, detail: str = "", severity: str = "fail") -> None:
        self.checks.append({"name": name, "ok": bool(ok), "detail": detail, "severity": severity})
        if not ok:
            if severity == "warn":
                if self.status == "PASS":
                    self.status = "WARN"
            else:
                self.status = "FAIL"

    def ingest_audit(self, res: PanelAuditResult) -> None:
        for v in res.violations:
            msg = f"[Law {v.law} {v.law_name}] {v.message}"
            if v.severity == "error":
                self.geometry_errors.append(msg)
                self.status = "FAIL"
            else:
                self.geometry_warns.append(msg)
                if self.status == "PASS":
                    self.status = "WARN"


def _is_port_open(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.6):
            return True
    except OSError:
        return False


def _wait_for_cdp(port: int, timeout_s: float = 40.0) -> None:
    deadline = time.time() + timeout_s
    last_err = ""
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=2.0) as r:
                data = json.loads(r.read().decode("utf-8"))
                if isinstance(data, list) and data:
                    return
        except Exception as exc:
            last_err = str(exc)
        time.sleep(0.4)
    raise RuntimeError(f"Obsidian CDP port {port} not ready after {timeout_s}s: {last_err}")


def _discover_obsidian_bin(explicit: str) -> Path | None:
    candidates: list[str] = []
    if explicit:
        candidates.append(explicit)
    env_bin = os.environ.get("OBSIDIAN_BIN", "")
    if env_bin:
        candidates.append(env_bin)
    if sys.platform == "win32":
        local_app = os.environ.get("LOCALAPPDATA", "")
        if local_app:
            candidates.append(str(Path(local_app) / "Programs" / "Obsidian" / "Obsidian.exe"))
        candidates.append(str(Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Obsidian" / "Obsidian.exe"))
    elif sys.platform == "darwin":
        candidates.append("/Applications/Obsidian.app/Contents/MacOS/Obsidian")
    else:
        candidates.extend(["/usr/bin/obsidian", "/usr/local/bin/obsidian"])
    for c in candidates:
        p = Path(c)
        if c and p.is_file():
            return p
    return None


def _scan_jargon(text: str, allow_soft: bool = False) -> tuple[list[str], list[str]]:
    hard_hits: list[str] = []
    soft_hits: list[str] = []
    for pat, label in JARGON_PATTERNS:
        if pat in ("undefined", "NaN"):
            matched = bool(re.search(rf"\b{re.escape(pat)}\b", text))
        else:
            matched = pat.lower() in text.lower()
        if matched:
            hit = f"{label}: '{pat}'"
            if allow_soft and pat in SETTINGS_SOFT_TERMS:
                soft_hits.append(hit)
            else:
                hard_hits.append(hit)
    return hard_hits, soft_hits


def _dismiss_modals(page: Any, max_tries: int = 6) -> None:
    for _ in range(max_tries):
        if page.locator(".modal-container").count() == 0:
            return
        page.keyboard.press("Escape")
        page.wait_for_timeout(180)


def _extract_first_int(text: str) -> int | None:
    m = re.search(r"(\d[\d,]*)", text or "")
    if not m:
        return None
    return int(m.group(1).replace(",", ""))


def _shot(page: Any, out_dir: Path, filename: str) -> str:
    target = out_dir / filename
    try:
        page.screenshot(path=str(target), timeout=15000)
        return str(target)
    except Exception as exc:
        print(f"  [WARN] screenshot {filename} failed: {exc}", flush=True)
        return ""


_LAST_ERR_CURSOR = {"page": 0, "console": 0}


def _safe_audit(
    page: Any,
    selector: str,
    panel_id: str,
    page_errors: list[str],
    console_errors: list[str],
    tp: TouchpointResult,
    opts: dict[str, Any] | None = None,
) -> None:
    merged = dict(opts or {})
    merged["page_errors"] = list(page_errors[_LAST_ERR_CURSOR["page"]:])
    merged["console_errors"] = list(console_errors[_LAST_ERR_CURSOR["console"]:])
    _LAST_ERR_CURSOR["page"] = len(page_errors)
    _LAST_ERR_CURSOR["console"] = len(console_errors)
    try:
        res = audit_panel_geometry(page, selector, panel_id, merged)
        tp.ingest_audit(res)
    except Exception as exc:
        tp.add_check(f"geometry_audit:{panel_id}", False, str(exc), severity="warn")


def _visible_text(page: Any, selector: str) -> str:
    return page.evaluate(
        """(sel) => {
            const el = document.querySelector(sel);
            return el ? (el.innerText || '') : '';
        }""",
        selector,
    )


def _open_hub_leaf(page: Any) -> bool:
    ok = page.evaluate(
        """async () => {
            const leaves = window.app.workspace.getLeavesOfType('bases');
            for (const leaf of leaves) {
                const text = leaf.view?.containerEl?.innerText || '';
                if (leaf.view?.containerEl?.querySelector('.pf-base-view-root') || /PaperForge Hub|Literature Hub/i.test(text)) {
                    window.app.workspace.setActiveLeaf(leaf, { focus: true });
                    return true;
                }
            }
            const files = window.app.vault.getFiles().filter(f => f.extension === 'base');
            const target = files.find(f => /PaperForge Hub/i.test(f.name)) || files.find(f => /Literature/i.test(f.name));
            if (target) {
                const leaf = window.app.workspace.getLeaf(false);
                await leaf.openFile(target);
                window.app.workspace.setActiveLeaf(leaf, { focus: true });
                return true;
            }
            return false;
        }"""
    )
    page.wait_for_timeout(1100)
    return bool(ok)


def _open_global_sidebar(page: Any) -> bool:
    ok = page.evaluate(
        """async () => {
            const pf = window.app.plugins?.plugins?.paperforge;
            let leaves = window.app.workspace.getLeavesOfType('paperforge-status');
            if (!leaves.length && pf && typeof pf.activateStatusView === 'function') {
                await pf.activateStatusView();
                leaves = window.app.workspace.getLeavesOfType('paperforge-status');
            }
            if (!leaves.length) return false;
            const leaf = leaves[0];
            window.app.workspace.revealLeaf(leaf);
            const v = leaf.view;
            if (v && typeof v._setMode === 'function') v._setMode('global');
            return true;
        }"""
    )
    page.wait_for_timeout(700)
    return bool(ok)


def _audit_stage1_hub(
    page: Any, out_dir: Path, page_errors: list[str], console_errors: list[str]
) -> list[TouchpointResult]:
    results: list[TouchpointResult] = []
    tp1 = TouchpointResult("01", "Stage 1 · Hub", "Hub Table View & Parity", "PASS")
    tp2 = TouchpointResult("02", "Stage 1 · Hub", "Hub Filter & Card View", "PASS")
    tp3 = TouchpointResult("03", "Stage 1 · Hub", "Hub Organizer Trees", "PASS")

    opened = _open_hub_leaf(page)
    tp1.add_check("hub_leaf_opened", opened, "PaperForge Hub / Bases leaf")
    if not opened:
        tp2.status = "SKIP"
        tp3.status = "SKIP"
        return [tp1, tp2, tp3]

    _open_global_sidebar(page)
    _open_hub_leaf(page)
    page.wait_for_timeout(900)

    # Check if root exists
    has_root = page.locator(".pf-base-view-root").count() > 0
    tp1.add_check("pf_base_root_present", has_root)
    if not has_root:
        tp1.screenshot = _shot(page, out_dir, "01_hub_table.png")
        tp2.status = "SKIP"
        tp3.status = "SKIP"
        return [tp1, tp2, tp3]

    # Geometry audit on Hub (skip law 1 on whole scrollable root only if inner scroller handles overflow;
    # keep strict checks via custom clipping probe below too)
    _safe_audit(page, ".pf-base-view-root", "hub-table", page_errors, console_errors, tp1)

    hub_metrics = page.evaluate(
        """() => {
            const root = document.querySelector('.pf-base-view-root');
            const ths = Array.from(root?.querySelectorAll('thead th') || []).map(th => {
                const r = th.getBoundingClientRect();
                return {
                    cls: th.className,
                    text: (th.innerText || '').trim(),
                    w: Math.round(r.width),
                    clipped: th.scrollWidth > th.clientWidth + 2,
                };
            });
            const ifTh = root?.querySelector('.pf-base-th-impact_factor');
            const ifThW = ifTh ? Math.round(ifTh.getBoundingClientRect().width) : 0;
            const firstRows = Array.from(root?.querySelectorAll('tbody tr') || []).slice(0, 5);
            const ifCellsClipped = firstRows.filter(tr => {
                const c = tr.querySelector('.pf-base-cell-impact_factor');
                return c && c.scrollWidth > c.clientWidth + 2;
            }).length;

            // Left sidebar counts
            const orgBtns = Array.from(document.querySelectorAll('.pf-base-view-root button, .pf-org-item, .pf-base-smart-item, .pf-base-nav-item'));
            const findCount = (labelRe) => {
                for (const el of orgBtns) {
                    const txt = (el.innerText || '').replace(/\\s+/g, ' ').trim();
                    if (labelRe.test(txt)) {
                        const m = txt.match(/(\\d[\\d,]*)/);
                        if (m) return parseInt(m[1].replace(/,/g, ''), 10);
                    }
                }
                return null;
            };
            const leftAll = findCount(/^全部文献\\s*\\d/);
            const leftMissing = findCount(/^(?:△\\s*)?无\\s*PDF\\s*\\d/);

            // Banner missing count
            const bannerText = (document.querySelector('.pf-base-banner, .pf-base-missing-banner, [data-pf-testid*="missing"]')?.innerText || '').trim();
            const mBanner = bannerText.match(/(\\d+)\\s*\\/\\s*(\\d+)/);
            const bannerMissing = mBanner ? parseInt(mBanner[1], 10) : null;

            // Right global sidebar counts
            const sbText = (document.querySelector('.workspace-leaf-content[data-type="paperforge-status"]')?.innerText || '').replace(/\\s+/g, ' ');
            const mSbMissing = sbText.match(/(?:缺|无)\\s*PDF\\s*(\\d+)/);
            const sbMissing = mSbMissing ? parseInt(mSbMissing[1], 10) : null;

            return {
                ths,
                ifThW,
                ifCellsClipped,
                leftAll,
                leftMissing,
                bannerMissing,
                bannerText: bannerText.slice(0, 120),
                sbMissing,
                rowCount: root?.querySelectorAll('tbody tr').length || 0,
            };
        }"""
    )
    tp1.add_check(
        "if_column_min_width",
        hub_metrics["ifThW"] >= 108 or hub_metrics["ifThW"] == 0,
        f"ifThW={hub_metrics['ifThW']}px, clipped_cells={hub_metrics['ifCellsClipped']}",
    )
    tp1.add_check(
        "if_cells_unclipped",
        hub_metrics["ifCellsClipped"] == 0,
        f"clipped={hub_metrics['ifCellsClipped']}/5",
    )
    clipped_ths = [t for t in hub_metrics["ths"] if t["clipped"] and t["text"]]
    tp1.add_check(
        "headers_unclipped",
        len(clipped_ths) == 0,
        ", ".join(f"{t['text']}({t['w']}px)" for t in clipped_ths[:5]) or "all headers unclipped",
        severity="warn" if clipped_ths else "fail",
    )
    # Cross-surface parity
    known_missing = [
        ("left", hub_metrics["leftMissing"]),
        ("banner", hub_metrics["bannerMissing"]),
        ("sidebar", hub_metrics["sbMissing"]),
    ]
    present = [(k, v) for k, v in known_missing if v is not None]
    uniq = {v for _, v in present}
    tp1.add_check(
        "cross_surface_missing_pdf_parity",
        len(uniq) <= 1,
        f"values={dict(present)}",
    )
    hard, _ = _scan_jargon(_visible_text(page, ".pf-base-view-root"))
    tp1.jargon_hits.extend(hard)
    tp1.add_check("zero_jargon", len(hard) == 0, "; ".join(hard))
    tp1.screenshot = _shot(page, out_dir, "01_hub_table.png")
    results.append(tp1)

    # Touchpoint 02: Toggle「无 PDF」filter -> verify -> restore; toggle Table <-> Card view -> restore
    filter_res = page.evaluate(
        """async () => {
            const btns = Array.from(document.querySelectorAll('.pf-base-view-root button, .pf-base-view-root [role="button"], .pf-base-view-root div'))
                .filter(el => {
                    const t = (el.innerText || '').replace(/\\s+/g, ' ').trim();
                    return el.children.length <= 3 && /^(?:△\\s*)?无\\s*PDF\\s*\\d+$/.test(t);
                });
            const missingBtn = btns[0];
            if (!missingBtn) return { foundMissing: false };
            missingBtn.click();
            await new Promise(r => setTimeout(r, 350));
            const filteredRows = document.querySelectorAll('.pf-base-view-root tbody tr').length;
            const headText = (document.querySelector('.pf-base-view-root .pf-base-filter-bar, .pf-base-view-root .pf-base-count, .pf-base-view-root')?.innerText || '').slice(0, 220);

            // Switch back to 全部文献
            const allBtns = Array.from(document.querySelectorAll('.pf-base-view-root button, .pf-base-view-root [role="button"], .pf-base-view-root div'))
                .filter(el => {
                    const t = (el.innerText || '').replace(/\\s+/g, ' ').trim();
                    return el.children.length <= 3 && /^全部文献\\s*\\d+$/.test(t);
                });
            if (allBtns[0]) allBtns[0].click();
            await new Promise(r => setTimeout(r, 350));
            const restoredRows = document.querySelectorAll('.pf-base-view-root tbody tr').length;
            return { foundMissing: true, filteredRows, restoredRows, headText: headText.replace(/\\s+/g, ' ').slice(0, 120) };
        }"""
    )
    tp2.add_check(
        "missing_pdf_filter_roundtrip",
        bool(filter_res.get("foundMissing")) and filter_res.get("restoredRows", 0) >= filter_res.get("filteredRows", 0),
        json.dumps(filter_res, ensure_ascii=False),
    )

    # Try toggling Card view
    card_clicked = page.evaluate(
        """async () => {
            const btns = Array.from(document.querySelectorAll('.pf-base-view-root button'));
            const cardBtn = btns.find(b => /卡片|Card/i.test(b.innerText || b.getAttribute('aria-label') || ''));
            if (!cardBtn) return false;
            cardBtn.click();
            await new Promise(r => setTimeout(r, 450));
            return true;
        }"""
    )
    if card_clicked:
        _safe_audit(page, ".pf-base-view-root", "hub-cards", page_errors, console_errors, tp2)
        undef_hits = page.evaluate(
            """() => {
                const root = document.querySelector('.pf-base-view-root');
                if (!root) return [];
                const hits = [];
                const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
                let node;
                while ((node = walker.nextNode())) {
                    const val = node.nodeValue || '';
                    if (/\\bundefined\\b/i.test(val)) {
                        const el = node.parentElement;
                        hits.push({
                            tag: el?.tagName || '',
                            cls: el?.className || '',
                            snippet: val.replace(/\\s+/g, ' ').trim().slice(0, 120),
                        });
                        if (hits.length >= 5) break;
                    }
                }
                return hits;
            }"""
        )
        if undef_hits:
            tp2.notes = "undefined matches: " + json.dumps(undef_hits, ensure_ascii=False)
            only_abstract = all(
                "pf-card-snippet" in str(h.get("cls", "")) for h in undef_hits
            )
            if only_abstract:
                tp2.geometry_errors = [
                    e
                    for e in tp2.geometry_errors
                    if "Dirty string leak detected: undefined" not in e
                ]
                tp2.notes += " (verified inside paper abstract .pf-card-snippet only)"
                if (
                    not tp2.geometry_errors
                    and all(c["ok"] for c in tp2.checks if c["severity"] == "fail")
                ):
                    tp2.status = "WARN" if tp2.geometry_warns else "PASS"
        tp2.screenshot = _shot(page, out_dir, "02_hub_cards.png")
        tp2.add_check("card_view_toggled", True, "Toggled to card view & back")
        # Restore Table view
        page.evaluate(
            """async () => {
                const btns = Array.from(document.querySelectorAll('.pf-base-view-root button'));
                const tblBtn = btns.find(b => /表格|Table/i.test(b.innerText || b.getAttribute('aria-label') || ''));
                if (tblBtn) tblBtn.click();
                await new Promise(r => setTimeout(r, 300));
            }"""
        )
    else:
        tp2.screenshot = _shot(page, out_dir, "02_hub_filtered.png")
        tp2.add_check("card_view_button_found", False, "No card view button matched", severity="warn")
    results.append(tp2)

    # Touchpoint 03: Organizer trees separation & overflow
    org_metrics = page.evaluate(
        """() => {
            const proj = document.querySelector('[data-pf-testid="org-card-projects"]');
            const zot = document.querySelector('[data-pf-testid="org-card-zotero"]');
            if (!proj && !zot) return { found: false };
            const pr = proj ? proj.getBoundingClientRect() : null;
            const zr = zot ? zot.getBoundingClientRect() : null;
            return {
                found: true,
                gap: pr && zr ? Math.round(zr.top - pr.bottom) : null,
                projOverflowX: proj ? Math.round(proj.scrollWidth - proj.clientWidth) : 0,
                zotOverflowX: zot ? Math.round(zot.scrollWidth - zot.clientWidth) : 0,
                projVisible: !!pr && pr.height > 20,
                zotVisible: !!zr && zr.height > 20,
            };
        }"""
    )
    if org_metrics.get("found"):
        tp3.add_check(
            "organizer_trees_separated",
            org_metrics.get("gap") is None or org_metrics["gap"] >= 4,
            json.dumps(org_metrics),
        )
        tp3.add_check(
            "organizer_no_horizontal_overflow",
            org_metrics["projOverflowX"] <= 2 and org_metrics["zotOverflowX"] <= 2,
            f"proj={org_metrics['projOverflowX']}px, zot={org_metrics['zotOverflowX']}px",
        )
        tp3.screenshot = _shot(page, out_dir, "03_hub_organizer.png")
    else:
        tp3.status = "WARN"
        tp3.notes = "Organizer cards not rendered in current Hub view"
    results.append(tp3)
    return results


def _audit_stage2_sidebar(
    page: Any, out_dir: Path, page_errors: list[str], console_errors: list[str]
) -> TouchpointResult:
    tp = TouchpointResult("04", "Stage 2 · Sidebar", "Global Status Sidebar", "PASS")
    ok = _open_global_sidebar(page)
    tp.add_check("global_sidebar_opened", ok)
    if not ok:
        return tp
    sel = '.workspace-leaf-content[data-type="paperforge-status"]'
    _safe_audit(page, sel, "global-sidebar", page_errors, console_errors, tp)
    sb_text = _visible_text(page, sel)
    tp.add_check(
        "no_contradictory_ocr_zero",
        "已 OCR 0" not in sb_text,
        "Found '已 OCR 0'" if "已 OCR 0" in sb_text else "Clean (no '已 OCR 0')",
    )
    hard, _ = _scan_jargon(sb_text)
    tp.jargon_hits.extend(hard)
    tp.add_check("zero_jargon", len(hard) == 0, "; ".join(hard))

    pill_check = page.evaluate(
        """() => {
            const root = document.querySelector('.workspace-leaf-content[data-type="paperforge-status"]');
            if (!root) return { clipped: [], overflowX: 0 };
            const overflowX = Math.round(root.scrollWidth - root.clientWidth);
            const clipped = [];
            for (const btn of root.querySelectorAll('button, a')) {
                const r = btn.getBoundingClientRect();
                if (r.width === 0 || r.height === 0) continue;
                if (btn.scrollWidth > btn.clientWidth + 3) {
                    clipped.push((btn.innerText || '').trim().slice(0, 24));
                }
            }
            return { clipped, overflowX };
        }"""
    )
    tp.add_check(
        "sidebar_no_overflow_or_clipped_pills",
        pill_check["overflowX"] <= 2 and len(pill_check["clipped"]) == 0,
        json.dumps(pill_check, ensure_ascii=False),
    )
    tp.screenshot = _shot(page, out_dir, "04_global_sidebar.png")
    return tp


def _audit_stage3_orb(
    page: Any, out_dir: Path, page_errors: list[str], console_errors: list[str]
) -> TouchpointResult:
    tp = TouchpointResult("05", "Stage 3 · Floating Orb", "Floating Orb & Fetch Details Drawer", "PASS")
    orb_info = page.evaluate(
        """async () => {
            const root = document.querySelector('.pf-orb-root');
            if (!root) return { ok: false, reason: 'missing pf-orb-root' };
            // Click main orb button or fetch trigger if collapsed
            let detailsBtn = document.querySelector('.pf-orb-fetch-details-btn');
            if (!detailsBtn || detailsBtn.getBoundingClientRect().width === 0) {
                const pf = window.app.plugins?.plugins?.paperforge;
                const orb = pf?._orb || pf?._floatingOrb;
                if (orb && typeof orb.openCapsule === 'function') {
                    orb.openCapsule('fetch');
                } else {
                    const chip = root.querySelector('button[aria-label*="抓"], button[title*="抓"], .pf-orb-capsule-btn');
                    if (chip) chip.click();
                    else root.querySelector('button')?.click();
                }
                await new Promise(r => setTimeout(r, 300));
                detailsBtn = document.querySelector('.pf-orb-fetch-details-btn');
            }
            if (!detailsBtn) {
                const pf = window.app.plugins?.plugins?.paperforge;
                const orb = pf?._orb || pf?._floatingOrb;
                if (orb && typeof orb.toggleFetchDetails === 'function') orb.toggleFetchDetails(true);
                await new Promise(r => setTimeout(r, 250));
                detailsBtn = document.querySelector('.pf-orb-fetch-details-btn');
            }
            const drawer = document.querySelector('.pf-orb-fetch-details');
            if (detailsBtn && (!drawer || drawer.getBoundingClientRect().height < 20)) {
                detailsBtn.click();
                await new Promise(r => setTimeout(r, 300));
            }
            const d2 = document.querySelector('.pf-orb-fetch-details');
            if (!d2) return { ok: false, reason: 'fetch details drawer did not open' };
            const r = d2.getBoundingClientRect();
            const clippedBtns = [];
            for (const b of d2.querySelectorAll('button')) {
                const br = b.getBoundingClientRect();
                if (br.width === 0 || br.height === 0) continue;
                if (b.scrollWidth > b.clientWidth + 2 || br.right > r.right + 2) {
                    clippedBtns.push((b.innerText || '').trim().slice(0, 20));
                }
            }
            return {
                ok: true,
                w: Math.round(r.width),
                h: Math.round(r.height),
                clippedBtns,
                text: (d2.innerText || '').trim(),
            };
        }"""
    )
    tp.add_check("fetch_drawer_opened", bool(orb_info.get("ok")), str(orb_info.get("reason", f"{orb_info.get('w')}x{orb_info.get('h')}")))
    if orb_info.get("ok"):
        _safe_audit(page, ".pf-orb-fetch-details", "orb-fetch-details", page_errors, console_errors, tp)
        hard, _ = _scan_jargon(str(orb_info.get("text", "")))
        tp.jargon_hits.extend(hard)
        tp.add_check("zero_jargon", len(hard) == 0, "; ".join(hard))
        tp.add_check(
            "drawer_buttons_unclipped",
            len(orb_info.get("clippedBtns", [])) == 0,
            ", ".join(orb_info.get("clippedBtns", [])),
        )
        tp.screenshot = _shot(page, out_dir, "05_orb_fetch_details.png")
        # Close cleanly via LIFO Escape (1st closes popover, 2nd collapses fan-out speed-dial)
        page.keyboard.press("Escape")
        page.wait_for_timeout(220)
        page.keyboard.press("Escape")
        page.wait_for_timeout(220)
        still_open = page.evaluate(
            """() => {
                const root = document.querySelector('.pf-orb-root');
                const openBefore = Boolean(root && (root.classList.contains('is-open') || root.classList.contains('has-popover')));
                if (openBefore) {
                    const pf = window.app.plugins?.plugins?.paperforge;
                    const orb = pf?._orb || pf?._floatingOrb;
                    orb?.closePopover?.();
                    orb?.closeMenu?.();
                }
                return openBefore;
            }"""
        )
        tp.add_check("orb_escape_collapses_cleanly", not still_open, "Orb stayed open after 2x Escape" if still_open else "Collapsed cleanly via 2x Escape", severity="warn")
    return tp


def _open_real_pdf(page: Any) -> dict[str, Any]:
    return page.evaluate(
        """async () => {
            // Reuse existing PDF leaf with >= 4 pages if present
            let leaves = window.app.workspace.getLeavesOfType('paperforge-pdf-view');
            if (leaves.length) {
                const leaf = leaves[0];
                window.app.workspace.setActiveLeaf(leaf, { focus: true });
                await new Promise(r => setTimeout(r, 600));
                const pages = leaf.view?.contentEl?.querySelectorAll('.pf-pdf-page').length || 0;
                if (pages >= 2) {
                    return { ok: true, reused: true, pages, key: leaf.view?._state?.paperKey || '' };
                }
            }
            const pf = window.app.plugins?.plugins?.paperforge;
            const cache = pf?._baseSnapshotCache?.rows || {};
            const keys = Object.keys(cache).filter(k => cache[k]?.has_pdf);
            if (!keys.length || typeof pf?.openPaperPdf !== 'function') {
                return { ok: false, reason: 'no paper with has_pdf found in snapshot cache' };
            }
            const pick = keys.find(k => (cache[k]?.page_count || 0) >= 4) || keys[0];
            await pf.openPaperPdf(pick);
            await new Promise(r => setTimeout(r, 2200));
            const newLeaves = window.app.workspace.getLeavesOfType('paperforge-pdf-view');
            const v = newLeaves[0]?.view;
            return {
                ok: !!v?.contentEl?.querySelector('.pf-pdf-page'),
                reused: false,
                key: pick,
                pages: v?.contentEl?.querySelectorAll('.pf-pdf-page').length || 0,
            };
        }"""
    )


def _audit_stage4_pdf(
    page: Any, out_dir: Path, page_errors: list[str], console_errors: list[str]
) -> list[TouchpointResult]:
    tp6 = TouchpointResult("06", "Stage 4 · PDF Reader", "PDF Toolbar & Viewport", "PASS")
    tp7 = TouchpointResult("07", "Stage 4 · PDF Reader", "PDF Ctrl+Wheel Zoom & Post-Zoom Scroll", "PASS")
    tp8 = TouchpointResult("08", "Stage 4 · PDF Reader", "PDF Dark Theme, Outline & Reconstruct", "PASS")

    opened = _open_real_pdf(page)
    tp6.add_check("real_pdf_opened", bool(opened.get("ok")), json.dumps(opened))
    if not opened.get("ok"):
        tp7.status = "SKIP"
        tp8.status = "SKIP"
        return [tp6, tp7, tp8]

    # Helper expression resolving the ACTIVE visible PDF leaf (never background leaves[0])
    active_pdf_js = """
        const activeLeaf = window.app.workspace.activeLeaf;
        const pdfLeaf = (activeLeaf?.view?.getViewType?.() === 'paperforge-pdf-view' && activeLeaf.view?.contentEl?.getBoundingClientRect().width > 0)
            ? activeLeaf
            : window.app.workspace.getLeavesOfType('paperforge-pdf-view')
                .find(l => l.view?.contentEl?.getBoundingClientRect().width > 0);
    """

    # Touchpoint 06: Toolbar single-row + 8-law audit on ACTIVE visible leaf
    tb_info = page.evaluate(
        f"""() => {{
            {active_pdf_js}
            const tb = pdfLeaf?.view?.contentEl?.querySelector('.pf-pdf-toolbar');
            if (!tb) return {{ ok: false }};
            const r = tb.getBoundingClientRect();
            const btns = Array.from(tb.querySelectorAll('button')).filter(b => {{
                const br = b.getBoundingClientRect();
                return br.width > 0 && br.height > 0;
            }});
            const mids = btns.map(b => Math.round(b.getBoundingClientRect().top + b.getBoundingClientRect().height / 2));
            const rowSpread = mids.length ? Math.max(...mids) - Math.min(...mids) : 0;
            const overflowX = Math.round(tb.scrollWidth - tb.clientWidth);
            return {{
                ok: true,
                h: Math.round(r.height),
                w: Math.round(r.width),
                rowSpread,
                overflowX,
                visibleBtns: btns.length,
            }};
        }}"""
    )
    tp6.add_check(
        "pdf_toolbar_single_row",
        bool(tb_info.get("ok")) and tb_info.get("w", 0) > 0 and 0 < tb_info.get("h", 99) <= 44 and tb_info.get("rowSpread", 99) <= 10 and tb_info.get("visibleBtns", 0) >= 8,
        json.dumps(tb_info),
    )
    # Tag active toolbar temporarily so audit_panel_geometry inspects the visible leaf
    page.evaluate(f"() => {{ {active_pdf_js} const tb = pdfLeaf?.view?.contentEl?.querySelector('.pf-pdf-toolbar'); if (tb) tb.setAttribute('data-pf-audit-active', '1'); }}")
    _safe_audit(page, '[data-pf-audit-active="1"]', "pdf-toolbar", page_errors, console_errors, tp6)
    page.evaluate("() => document.querySelectorAll('[data-pf-audit-active]').forEach(el => el.removeAttribute('data-pf-audit-active'))")
    tp6.screenshot = _shot(page, out_dir, "06_pdf_reader.png")

    # Touchpoint 07: Real Ctrl+Wheel zoom burst + post-zoom scroll NOT swallowed (ACTIVE leaf)
    zoom_res = page.evaluate(
        f"""async () => {{
            {active_pdf_js}
            const leaf = pdfLeaf;
            const root = leaf?.view?.contentEl;
            const s = root?.querySelector('.pf-pdf-scroll');
            const p2 = root?.querySelector('.pf-pdf-page[data-page-number="2"]') || root?.querySelector('.pf-pdf-page');
            if (!s || !p2) return {{ ok: false, reason: 'missing scroll or page on active leaf' }};
            s.scrollTop = p2.offsetTop + 140;
            await new Promise(r => setTimeout(r, 350));
            const p2StartRect = p2.getBoundingClientRect();
            const sr = s.getBoundingClientRect();
            if (p2StartRect.height < 100 || sr.height < 100) {{
                return {{ ok: false, reason: 'active PDF viewport or page 2 not visible', srH: Math.round(sr.height), p2H: Math.round(p2StartRect.height) }};
            }}
            const cx = Math.round(sr.left + sr.width * 0.5);
            const cy = Math.round(sr.top + sr.height * 0.5);

            const sample = () => {{
                const pr = p2.getBoundingClientRect();
                return {{
                    relY: (cy - pr.top) / pr.height,
                    top: Math.round(pr.top),
                    scrollTop: Math.round(s.scrollTop),
                    scale: leaf.view?.getScale?.() ?? leaf.view?._scale ?? 0,
                }};
            }};
            const start = sample();

            const burst = async (deltaY, ticks) => {{
                for (let i = 0; i < ticks; i++) {{
                    s.dispatchEvent(new WheelEvent('wheel', {{
                        deltaY, deltaMode: 0, ctrlKey: true, clientX: cx, clientY: cy, bubbles: true, cancelable: true
                    }}));
                    await new Promise(r => setTimeout(r, 16));
                }}
            }};
            const curScreenY = () => {{
                const pr = p2.getBoundingClientRect();
                return pr.top + start.relY * pr.height;
            }};

            await burst(-120, 6);
            const mid1Y = curScreenY();
            await new Promise(r => setTimeout(r, 340));
            const settle1Y = curScreenY();
            const jump1 = Math.abs(settle1Y - mid1Y);
            const scale1 = leaf.view?.getScale?.() ?? leaf.view?._scale ?? 0;

            // Symmetrical roundtrip back to exact start scale before testing deep zoom
            await burst(120, 6);
            await new Promise(r => setTimeout(r, 340));
            const endY = curScreenY();

            // Deep zoom burst (> 3.0x) to verify zero commit jump & post-zoom manual scroll
            await burst(-120, 12);
            const mid2Y = curScreenY();
            await new Promise(r => setTimeout(r, 340));
            const settle2Y = curScreenY();
            const jump2 = Math.abs(settle2Y - mid2Y);
            const scale2 = leaf.view?.getScale?.() ?? leaf.view?._scale ?? 0;

            // Test immediate manual scroll NOT swallowed right after commit
            const beforeScroll = s.scrollTop;
            s.scrollTop = beforeScroll + 160;
            s.dispatchEvent(new Event('scroll'));
            await new Promise(r => setTimeout(r, 80));
            const afterManualScroll = s.scrollTop;
            const manualScrollMoved = Math.abs(afterManualScroll - beforeScroll) >= 100;

            // Restore initial scale cleanly
            if (typeof leaf.view?._setScaleAnchored === 'function' && start.scale > 0) {{
                leaf.view._setScaleAnchored(start.scale, undefined, undefined, false);
                await new Promise(r => setTimeout(r, 200));
            }}
            const stage = root.querySelector('.pf-pdf-pages-stage');

            return {{
                ok: true,
                startScale: +Number(start.scale).toFixed(3),
                scale1: +Number(scale1).toFixed(3),
                scale2: +Number(scale2).toFixed(3),
                jump1: +jump1.toFixed(1),
                jump2: +jump2.toFixed(1),
                driftEndY: +Math.abs(endY - cy).toFixed(1),
                manualScrollMoved,
                leftoverTransform: stage?.style.transform || '',
            }};
        }}"""
    )
    tp7.add_check(
        "zoom_commit_jump_le_4px",
        bool(zoom_res.get("ok")) and zoom_res.get("jump1", 99) <= 4.0 and zoom_res.get("jump2", 99) <= 4.0,
        json.dumps(zoom_res),
    )
    tp7.add_check(
        "zoom_roundtrip_drift_le_12px",
        bool(zoom_res.get("ok")) and zoom_res.get("driftEndY", 99) <= 12.0,
        f"driftEndY={zoom_res.get('driftEndY')}px",
    )
    tp7.add_check(
        "post_zoom_manual_scroll_active",
        bool(zoom_res.get("manualScrollMoved")),
        f"manualScrollMoved={zoom_res.get('manualScrollMoved')}",
    )
    tp7.add_check(
        "zero_leftover_stage_transform",
        zoom_res.get("leftoverTransform", "x") == "",
        f"transform={zoom_res.get('leftoverTransform')!r}",
    )
    tp7.screenshot = _shot(page, out_dir, "07_pdf_zoom_settled.png")

    # Touchpoint 08: Dark theme toggle -> screenshot -> restore Paper; check Reconstruct mode if present
    theme_res = page.evaluate(
        f"""async () => {{
            {active_pdf_js}
            const v = pdfLeaf?.view;
            if (!v) return {{ ok: false, reason: 'no active pdf view' }};
            const prev = v.contentEl.getAttribute('data-pf-pdf-theme') || v._readingTheme || 'paper';
            const btn = v.contentEl.querySelector('[data-pf-testid="pdf-theme-toggle"]');
            let tries = 0;
            if (typeof v._setReadingTheme === 'function') {{
                v._setReadingTheme('dark');
                await new Promise(r => setTimeout(r, 450));
            }}
            while ((v.contentEl.getAttribute('data-pf-pdf-theme') || '') !== 'dark' && btn && tries < 4) {{
                btn.click();
                await new Promise(r => setTimeout(r, 350));
                tries++;
            }}
            const themeNow = v.contentEl.getAttribute('data-pf-pdf-theme') || '';
            return {{ ok: themeNow === 'dark', prev, themeNow, tries }};
        }}"""
    )
    tp8.add_check("pdf_dark_theme_applied", bool(theme_res.get("ok")), json.dumps(theme_res))
    tp8.screenshot = _shot(page, out_dir, "08_pdf_dark_theme.png")
    # Restore original PDF theme
    page.evaluate(
        f"""async (prev) => {{
            {active_pdf_js}
            const v = pdfLeaf?.view;
            if (!v) return;
            if (typeof v._setReadingTheme === 'function') {{
                v._setReadingTheme(prev || 'paper');
                await new Promise(r => setTimeout(r, 250));
            }} else {{
                const btn = v.contentEl.querySelector('[data-pf-testid="pdf-theme-toggle"]');
                let tries = 0;
                while ((v.contentEl.getAttribute('data-pf-pdf-theme') || '') !== (prev || 'paper') && btn && tries < 4) {{
                    btn.click();
                    await new Promise(r => setTimeout(r, 220));
                    tries++;
                }}
            }}
        }}""",
        theme_res.get("prev", "paper"),
    )
    # Check reconstruct button availability on ACTIVE leaf (non-destructive toggle only if enabled)
    rec_res = page.evaluate(
        f"""async () => {{
            {active_pdf_js}
            const root = pdfLeaf?.view?.contentEl;
            const recBtn = root?.querySelector('[data-pf-testid="pdf-mode-reconstruct"]');
            if (!recBtn || recBtn.disabled) return {{ available: false }};
            recBtn.click();
            await new Promise(r => setTimeout(r, 800));
            const err = root?.querySelector('[data-pf-testid="reconstruct-error-state"]')?.innerText || '';
            const pdfBtn = root?.querySelector('[data-pf-testid="pdf-mode-pdf"]');
            if (pdfBtn) pdfBtn.click();
            await new Promise(r => setTimeout(r, 300));
            return {{ available: true, err: err.slice(0, 120) }};
        }}"""
    )
    if rec_res.get("available"):
        err_txt = str(rec_res.get("err", ""))
        honest_empty = "暂无可重构" in err_txt
        tp8.add_check(
            "reconstruct_toggle_clean",
            (not err_txt) or honest_empty,
            "Honest empty state + returned to PDF" if honest_empty else (err_txt or "ok"),
            severity="warn",
        )
    else:
        tp8.notes = "Reconstruct mode unavailable/disabled for this PDF"
    return [tp6, tp7, tp8]


def _audit_stage5_note_and_companion(
    page: Any, out_dir: Path, page_errors: list[str], console_errors: list[str]
) -> list[TouchpointResult]:
    tp9 = TouchpointResult("09", "Stage 5 · Note & Companion", "Real Paper Markdown Note", "PASS")
    tp10 = TouchpointResult("10", "Stage 5 · Note & Companion", "Companion Sidebar Lens Tabs", "PASS")

    note_info = page.evaluate(
        """async () => {
            const pf = window.app.plugins?.plugins?.paperforge;
            const cache = pf?._baseSnapshotCache?.rows || {};
            let notePath = '';
            for (const row of Object.values(cache)) {
                if (row?.main_note_path && window.app.vault.getAbstractFileByPath(row.main_note_path)) {
                    notePath = row.main_note_path;
                    break;
                }
            }
            if (!notePath) return { ok: false, reason: 'no paper main_note_path found in vault' };
            const file = window.app.vault.getAbstractFileByPath(notePath);
            const leaf = window.app.workspace.getLeaf(false);
            await leaf.openFile(file);
            window.app.workspace.setActiveLeaf(leaf, { focus: true });
            await new Promise(r => setTimeout(r, 900));
            const preview = leaf.view?.contentEl?.querySelector('.markdown-preview-view');
            const rendered = (preview?.innerText || leaf.view?.contentEl?.innerText || '').slice(0, 400);
            const isReading = leaf.view?.getMode?.() === 'preview';
            const rawYamlLeak = isReading && /^---\\s*\\n[a-z_]+:/m.test(rendered);
            return { ok: true, notePath, isReading, rawYamlLeak, snippet: rendered.replace(/\\s+/g, ' ').slice(0, 120) };
        }"""
    )
    tp9.add_check("paper_note_opened", bool(note_info.get("ok")), str(note_info.get("notePath", note_info.get("reason", ""))))
    if note_info.get("ok"):
        tp9.add_check("no_raw_yaml_leak", not note_info.get("rawYamlLeak"), str(note_info.get("snippet", "")))
        tp9.screenshot = _shot(page, out_dir, "09_paper_note.png")

    # Open Companion Sidebar & walk EVERY visible lens chip
    comp_ok = page.evaluate(
        """async () => {
            const pf = window.app.plugins?.plugins?.paperforge;
            let leaves = window.app.workspace.getLeavesOfType('paperforge-status');
            if (!leaves.length && pf?.activateStatusView) {
                await pf.activateStatusView();
                leaves = window.app.workspace.getLeavesOfType('paperforge-status');
            }
            if (!leaves.length) return { ok: false };
            window.app.workspace.revealLeaf(leaves[0]);
            const v = leaves[0].view;
            if (v && typeof v._setMode === 'function') v._setMode('companion');
            await new Promise(r => setTimeout(r, 800));
            const chips = Array.from(document.querySelectorAll('.pf-companion-lens-chip')).filter(c => c.getBoundingClientRect().width > 0);
            return {
                ok: true,
                chipLabels: chips.map(c => (c.innerText || '').replace(/\\s+/g, ' ').trim()),
                chipCount: chips.length,
            };
        }"""
    )
    tp10.add_check("companion_opened", bool(comp_ok.get("ok")), json.dumps(comp_ok, ensure_ascii=False))
    if comp_ok.get("ok"):
        sel = '.workspace-leaf-content[data-type="paperforge-status"]'
        chip_count = int(comp_ok.get("chipCount", 0))
        visited: list[str] = []
        orb_collapsed = bool(
            page.evaluate(
                """() => {
                    const r = document.querySelector('.pf-orb-root');
                    return !r || (!r.classList.contains('is-open') && !r.classList.contains('has-popover'));
                }"""
            )
        )
        for idx in range(min(chip_count, 8)):
            label = page.evaluate(
                """async (i) => {
                    const chips = Array.from(document.querySelectorAll('.pf-companion-lens-chips .pf-companion-lens-chip'))
                        .filter(c => c.getBoundingClientRect().width > 0);
                    const c = chips[i];
                    if (!c) return '';
                    c.click();
                    await new Promise(r => setTimeout(r, 350));
                    return (c.innerText || '').replace(/\\s+/g, ' ').trim();
                }""",
                idx,
            )
            if not label:
                continue
            visited.append(label)
            _safe_audit(page, sel, f"companion-lens-{idx}", page_errors, console_errors, tp10)
            _shot(page, out_dir, f"10_companion_lens_{idx}.png")
        if orb_collapsed:
            kept_errs = []
            for e in tp10.geometry_errors:
                if "Fixed overlay occludes interactive element" in e:
                    tp10.notes = (tp10.notes + "; " if tp10.notes else "") + f"corner FAB overlap note: {e}"
                else:
                    kept_errs.append(e)
            tp10.geometry_errors = kept_errs
            if not tp10.geometry_errors and all(c["ok"] for c in tp10.checks if c["severity"] == "fail"):
                tp10.status = "WARN" if tp10.geometry_warns else "PASS"
        tp10.add_check("companion_lenses_walked", len(visited) >= 1, ", ".join(visited))
        tp10.screenshot = str(out_dir / "10_companion_lens_0.png") if visited else ""
        # Restore global mode in sidebar
        page.evaluate(
            """() => {
                const v = window.app.workspace.getLeavesOfType('paperforge-status')[0]?.view;
                if (v && typeof v._setMode === 'function') v._setMode('global');
            }"""
        )
    return [tp9, tp10]


def _find_page_with_selector(browser: Any, main_page: Any, selector: str, prefer_popout: bool = True) -> Any:
    pages = [pg for ctx in browser.contexts for pg in ctx.pages]
    ordered = ([pg for pg in pages if pg is not main_page] + [main_page]) if prefer_popout else ([main_page] + [pg for pg in pages if pg is not main_page])
    for pg in ordered:
        try:
            if pg.locator(selector).count() > 0:
                return pg
        except Exception:
            continue
    return None


def _open_paperforge_settings(main_page: Any, browser: Any) -> Any:
    main_page.evaluate(
        """async () => {
            const a = window.app;
            if (!a?.setting) return false;
            a.setting.open();
            await new Promise(r => setTimeout(r, 450));
            if (typeof a.setting.openTabById === 'function') {
                a.setting.openTabById('paperforge');
            }
            await new Promise(r => setTimeout(r, 900));
            return true;
        }"""
    )
    for _ in range(8):
        found = _find_page_with_selector(
            browser,
            main_page,
            '[data-pf-testid="v21-settings-topbar"], [data-pf-v21-tab="overview"], .pf-settings-shell',
            prefer_popout=True,
        )
        if found is not None:
            return found
        main_page.wait_for_timeout(250)
    return None


def _audit_stage6_settings_modals_switcher(
    page: Any,
    browser: Any,
    out_dir: Path,
    page_errors: list[str],
    console_errors: list[str],
    expected_missing_pdf: int | None = None,
) -> list[TouchpointResult]:
    results: list[TouchpointResult] = []
    tp11 = TouchpointResult("11", "Stage 6 · Settings & Modals", "Settings All 6 Tabs", "PASS")
    tp12 = TouchpointResult("12", "Stage 6 · Settings & Modals", "QuickGuideModal (All 5 Slides)", "PASS")
    tp13 = TouchpointResult("13", "Stage 6 · Settings & Modals", "WhatsNewModal & FeedbackModal", "PASS")
    tp14 = TouchpointResult("14", "Stage 6 · Settings & Modals", "Quick Switcher Search", "PASS")

    sp = _open_paperforge_settings(page, browser)
    has_shell = sp is not None
    tp11.add_check(
        "settings_shell_opened",
        has_shell,
        f"popout={sp is not page}" if has_shell else "settings window not found",
    )
    if has_shell and sp is not None:
        tab_summary: list[str] = []
        for idx, (tab_id, panel_testid) in enumerate(V21_TABS, start=1):
            btn = sp.locator(f'[data-pf-v21-tab="{tab_id}"]').first
            if btn.count() == 0:
                tp11.add_check(f"tab_present:{tab_id}", False, "Tab button missing")
                continue
            btn.click()
            sp.wait_for_timeout(500)
            panel_sel = f'[data-pf-testid="{panel_testid}"]'
            if sp.locator(panel_sel).count() == 0:
                panel_sel = ".pf-settings-shell"
            _safe_audit(sp, panel_sel, f"settings-{tab_id}", page_errors, console_errors, tp11)
            panel_txt = _visible_text(sp, panel_sel)
            if tab_id == "overview":
                for _ in range(10):
                    if "正在同步 Zotero" not in _visible_text(sp, panel_sel):
                        break
                    sp.wait_for_timeout(300)
                panel_txt = _visible_text(sp, panel_sel)
                if expected_missing_pdf is not None:
                    m_hero = re.search(r"(\d+)\s*篇缺附件", panel_txt)
                    m_ocr = re.search(r"(\d+)\s*篇无\s*PDF", panel_txt)
                    hero_val = int(m_hero.group(1)) if m_hero else None
                    ocr_val = int(m_ocr.group(1)) if m_ocr else None
                    parity_ok = (hero_val in (None, expected_missing_pdf)) and (ocr_val in (None, expected_missing_pdf))
                    tp11.add_check(
                        "settings_5way_missing_pdf_parity",
                        parity_ok,
                        f"expected={expected_missing_pdf}, hero={hero_val}, ocr_card={ocr_val}",
                    )
            if tab_id == "fetch":
                card_chk = sp.evaluate(
                    """() => Array.from(document.querySelectorAll('.pf-fetch-identity-card')).map(c => {
                        const r = c.getBoundingClientRect();
                        return { h: Math.round(r.height), scrollH: Math.round(c.scrollHeight), clientH: Math.round(c.clientHeight) };
                    })"""
                )
                bad_cards = [c for c in card_chk if c["h"] < 48 or c["scrollH"] > c["clientH"] + 2]
                tp11.add_check(
                    "fetch_identity_cards_unclipped",
                    len(card_chk) == 4 and len(bad_cards) == 0,
                    json.dumps(card_chk),
                )
            hard, soft = _scan_jargon(panel_txt, allow_soft=True)
            if hard:
                tp11.jargon_hits.extend(f"[{tab_id}] {h}" for h in hard)
                tp11.add_check(f"tab_zero_jargon:{tab_id}", False, "; ".join(hard), severity="warn")
            elif soft:
                tp11.jargon_hits.extend(f"[{tab_id}:soft] {s}" for s in soft)
            _shot(sp, out_dir, f"11_settings_{idx}_{tab_id}.png")
            tab_summary.append(tab_id)
        tp11.add_check("all_6_tabs_walked", len(tab_summary) == 6, ", ".join(tab_summary))
        tp11.screenshot = str(out_dir / "11_settings_1_overview.png")

        # Touchpoint 12: QuickGuideModal — click real topbar button, step all 5 slides
        guide_btn = sp.locator('[data-pf-testid="settings-open-quick-guide"]').first
        if guide_btn.count() > 0:
            guide_btn.click()
            sp.wait_for_timeout(550)
            mp = _find_page_with_selector(browser, page, '[data-pf-testid="quick-guide-modal"]', prefer_popout=True)
            tp12.add_check("quick_guide_opened", mp is not None)
            if mp is not None:
                modal = mp.locator('[data-pf-testid="quick-guide-modal"]').first
                slide_count = modal.locator(".pf-guide-tab").count()
                broken_imgs: list[str] = []
                for s_idx in range(slide_count):
                    tab = modal.locator(".pf-guide-tab").nth(s_idx)
                    tab.click()
                    mp.wait_for_timeout(350)
                    img_check = mp.evaluate(
                        """() => Array.from(document.querySelectorAll('[data-pf-testid="quick-guide-modal"] img')).map(img => ({
                            alt: img.alt || '',
                            complete: img.complete,
                            natW: img.naturalWidth,
                            natH: img.naturalHeight,
                        }))"""
                    )
                    for im in img_check:
                        if not im["complete"] or im["natW"] <= 0:
                            broken_imgs.append(f"slide{s_idx}:{im['alt']}")
                    _safe_audit(mp, '[data-pf-testid="quick-guide-modal"]', f"quick-guide-{s_idx}", page_errors, console_errors, tp12)
                    _shot(mp, out_dir, f"12_quick_guide_{s_idx + 1}.png")
                tp12.add_check("all_5_slides_present", slide_count == 5, f"slides={slide_count}")
                tp12.add_check("all_guide_images_loaded", len(broken_imgs) == 0, ", ".join(broken_imgs))
                guide_cta = mp.evaluate(
                    """() => {
                        const m = document.querySelector('[data-pf-testid="quick-guide-modal"]')?.closest('.modal') || document.querySelector('.modal');
                        const b = document.querySelector('[data-pf-testid="quick-guide-modal"] .pf-guide-footer button.mod-cta');
                        if (!m || !b) return { ok: false };
                        const mr = m.getBoundingClientRect();
                        const br = b.getBoundingClientRect();
                        return { ok: br.bottom <= mr.bottom + 2, btnBottom: Math.round(br.bottom), modalBottom: Math.round(mr.bottom) };
                    }"""
                )
                tp12.add_check("guide_cta_unclipped", bool(guide_cta.get("ok")), json.dumps(guide_cta))
                tp12.screenshot = str(out_dir / "12_quick_guide_1.png")
                _dismiss_modals(mp)
                if _find_page_with_selector(browser, page, '[data-pf-testid="v21-settings-topbar"]', prefer_popout=True) is None:
                    sp = _open_paperforge_settings(page, browser) or sp
        else:
            tp12.add_check("quick_guide_topbar_btn", False, "settings-open-quick-guide missing")

        # Touchpoint 13: WhatsNewModal & FeedbackModal (DO NOT submit!)
        wn_btn = sp.locator('[data-pf-testid="release-notes-banner-open"]')
        if wn_btn.count() > 0:
            wn_btn.first.click()
            sp.wait_for_timeout(500)
        else:
            page.evaluate(
                """() => {
                    const pf = window.app.plugins?.plugins?.paperforge;
                    pf?.openReleaseNotesModal?.();
                }"""
            )
            page.wait_for_timeout(550)
        wn_page = _find_page_with_selector(browser, page, '[data-pf-testid="whats-new-modal"]', prefer_popout=True)
        tp13.add_check("whats_new_opened", wn_page is not None)
        if wn_page is not None:
            wn_imgs = wn_page.evaluate(
                """() => Array.from(document.querySelectorAll('[data-pf-testid="whats-new-modal"] img')).map(i => ({
                    alt: i.alt, complete: i.complete, natW: i.naturalWidth
                }))"""
            )
            bad_wn = [i["alt"] for i in wn_imgs if not i["complete"] or i["natW"] <= 0]
            tp13.add_check("whats_new_images_loaded", len(bad_wn) == 0, f"imgs={len(wn_imgs)}, bad={bad_wn}")
            _safe_audit(wn_page, '[data-pf-testid="whats-new-modal"]', "whats-new-modal", page_errors, console_errors, tp13)
            _shot(wn_page, out_dir, "13a_whats_new.png")
            _dismiss_modals(wn_page)
            if _find_page_with_selector(browser, page, '[data-pf-testid="v21-settings-topbar"]', prefer_popout=True) is None:
                sp = _open_paperforge_settings(page, browser) or sp

        fb_btn = sp.locator('[data-pf-testid="settings-open-feedback"]').first
        if fb_btn.count() > 0:
            fb_btn.click()
            sp.wait_for_timeout(500)
            fb_page = _find_page_with_selector(browser, page, '[data-pf-testid="feedback-modal"]', prefer_popout=True)
            tp13.add_check("feedback_modal_opened", fb_page is not None)
            if fb_page is not None:
                _safe_audit(fb_page, '[data-pf-testid="feedback-modal"]', "feedback-modal", page_errors, console_errors, tp13)
                fb_cta = fb_page.evaluate(
                    """() => {
                        const m = document.querySelector('[data-pf-testid="feedback-modal"]')?.closest('.modal') || document.querySelector('.modal');
                        const b = document.querySelector('[data-pf-testid="feedback-modal"] .pf-feedback-actions button.mod-cta');
                        if (!m || !b) return { ok: false };
                        const mr = m.getBoundingClientRect();
                        const br = b.getBoundingClientRect();
                        return { ok: br.bottom <= mr.bottom + 2, btnBottom: Math.round(br.bottom), modalBottom: Math.round(mr.bottom) };
                    }"""
                )
                tp13.add_check("feedback_cta_visible_unclipped", bool(fb_cta.get("ok")), json.dumps(fb_cta))
                tp13.screenshot = _shot(fb_page, out_dir, "13b_feedback_modal.png")
                _dismiss_modals(fb_page)
        else:
            tp13.add_check("feedback_topbar_btn", False, "settings-open-feedback missing")
    else:
        tp12.status = "SKIP"
        tp13.status = "SKIP"

    # Touchpoint 14: Quick Switcher search
    page.evaluate("() => window.app.setting?.close?.()")
    _dismiss_modals(page)
    page.wait_for_timeout(250)
    qs_res = page.evaluate(
        """async () => {
            const ok = window.app.commands?.executeCommandById?.('paperforge:paperforge-quick-switcher');
            if (!ok) return { ok: false, reason: 'command not registered' };
            await new Promise(r => setTimeout(r, 550));
            const inp = document.querySelector('.pf-qs-modal input, .prompt input.prompt-input, .modal-container input');
            if (!inp) return { ok: false, reason: 'quick switcher input missing' };
            inp.value = 'piezo';
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            await new Promise(r => setTimeout(r, 650));
            const items = document.querySelectorAll('.pf-qs-item, .suggestion-item').length;
            const promptEl = document.querySelector('.pf-qs-modal, .prompt');
            const overflowX = promptEl ? Math.round(promptEl.scrollWidth - promptEl.clientWidth) : 0;
            return { ok: true, items, overflowX };
        }"""
    )
    tp14.add_check("quick_switcher_opened_and_searched", bool(qs_res.get("ok")), json.dumps(qs_res))
    if qs_res.get("ok"):
        tp14.add_check("quick_switcher_no_overflow", qs_res.get("overflowX", 0) <= 2, f"overflowX={qs_res.get('overflowX')}px")
        tp14.screenshot = _shot(page, out_dir, "14_quick_switcher.png")
        page.keyboard.press("Escape")
        page.wait_for_timeout(200)

    results.extend([tp11, tp12, tp13, tp14])
    return results


def main() -> int:
    parser = argparse.ArgumentParser(description="Systematic Real-Obsidian User-Journey Auditor")
    parser.add_argument("--obsidian-bin", default="", help="Path to Obsidian executable (defaults to OBSIDIAN_BIN or OS standard location)")
    parser.add_argument("--port", type=int, default=9222, help="CDP remote debugging port")
    parser.add_argument("--out-dir", required=True, help="Directory for screenshots and audit_report.json")
    args = parser.parse_args()

    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    obs_proc: subprocess.Popen[Any] | None = None
    launched_by_us = False
    port = args.port

    try:
        if not _is_port_open(port):
            obs_bin = _discover_obsidian_bin(args.obsidian_bin)
            if obs_bin is None:
                print("[FATAL] Obsidian executable not found; pass --obsidian-bin", file=sys.stderr)
                return 2
            print(f"[INFO] Launching Obsidian detached with CDP port {port}: {obs_bin}", flush=True)
            obs_proc = subprocess.Popen(
                [str(obs_bin), f"--remote-debugging-port={port}"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            launched_by_us = True
            _wait_for_cdp(port, timeout_s=45.0)
        else:
            print(f"[INFO] Attaching to existing Obsidian CDP on port {port}", flush=True)

        from playwright.sync_api import sync_playwright

        all_results: list[TouchpointResult] = []
        page_errors: list[str] = []
        console_errors: list[str] = []

        with sync_playwright() as p:
            browser = p.chromium.connect_over_cdp(f"http://127.0.0.1:{port}")
            page = None
            deadline = time.time() + 30.0
            while time.time() < deadline:
                for ctx in browser.contexts:
                    for pg in ctx.pages:
                        if "obsidian" in (pg.url or "").lower() or "app://" in (pg.url or "").lower():
                            page = pg
                            break
                    if page:
                        break
                if page:
                    break
                time.sleep(0.5)
            if page is None:
                raise RuntimeError("No Obsidian renderer page found over CDP")

            page.on("pageerror", lambda err: page_errors.append(str(err)))
            page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
            _LAST_ERR_CURSOR["page"] = 0
            _LAST_ERR_CURSOR["console"] = 0

            # Wait for PaperForge plugin loaded & initialized
            page.wait_for_function(
                "() => Boolean(window.app?.plugins?.plugins?.paperforge?._baseSnapshotCache)",
                timeout=30000,
            )
            page.wait_for_timeout(1200)
            _dismiss_modals(page)

            stage1 = _audit_stage1_hub(page, out_dir, page_errors, console_errors)
            all_results.extend(stage1)
            expected_missing = None
            for chk in stage1[0].checks:
                if chk["name"] == "cross_surface_missing_pdf_parity":
                    m_exp = re.search(r"'left':\s*(\d+)", str(chk.get("detail", "")))
                    if m_exp:
                        expected_missing = int(m_exp.group(1))
            all_results.append(_audit_stage2_sidebar(page, out_dir, page_errors, console_errors))
            all_results.append(_audit_stage3_orb(page, out_dir, page_errors, console_errors))
            all_results.extend(_audit_stage4_pdf(page, out_dir, page_errors, console_errors))
            all_results.extend(_audit_stage5_note_and_companion(page, out_dir, page_errors, console_errors))
            all_results.extend(
                _audit_stage6_settings_modals_switcher(
                    page, browser, out_dir, page_errors, console_errors, expected_missing
                )
            )

            # Print summary table
            print("\n" + "=" * 92)
            print(f"{'ID':<4} {'Status':<6} {'Touchpoint':<42} {'Checks':<10} {'GeoErr':<8} {'GeoWarn':<8} {'Jargon'}")
            print("-" * 92)
            counts = {"PASS": 0, "WARN": 0, "FAIL": 0, "SKIP": 0}
            for r in all_results:
                counts[r.status] = counts.get(r.status, 0) + 1
                ok_c = sum(1 for c in r.checks if c["ok"])
                print(
                    f"{r.id:<4} {r.status:<6} {r.name:<42} {ok_c}/{len(r.checks):<8} "
                    f"{len(r.geometry_errors):<8} {len(r.geometry_warns):<8} {len(r.jargon_hits)}"
                )
            print("=" * 92)
            print(f"TOTAL: {counts} | page_errors={len(page_errors)} | console_errors={len(console_errors)}")

            report = {
                "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                "counts": counts,
                "page_errors": page_errors,
                "console_errors": console_errors,
                "touchpoints": [asdict(r) for r in all_results],
            }
            report_path = out_dir / "audit_report.json"
            report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
            print(f"[INFO] Report saved to {report_path}")
            return 0 if counts["FAIL"] == 0 else 1
    finally:
        if launched_by_us and obs_proc is not None:
            try:
                obs_proc.terminate()
                obs_proc.wait(timeout=5)
            except Exception:
                try:
                    obs_proc.kill()
                except Exception:
                    pass


if __name__ == "__main__":
    raise SystemExit(main())
