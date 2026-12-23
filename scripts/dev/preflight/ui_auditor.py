"""Universal 7-Law Frontend Visual/Geometry Fortress & Visual Contact Sheet.

Runs deterministic DOM geometry audits, pixel-diff regression checks against
stored baselines, and builds a self-contained HTML contact sheet for the
PaperForge 4-Vault local preflight suite.
"""

from __future__ import annotations

import html
import os
import re
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from PIL import Image, ImageChops, ImageOps
from playwright.sync_api import Locator, Page

FREEZE_CSS = """
*, *::before, *::after {
    animation-duration: 0s !important;
    animation-delay: 0s !important;
    transition-duration: 0s !important;
    transition-delay: 0s !important;
    caret-color: transparent !important;
}
""".strip()

LAW_NAMES: dict[int, str] = {
    1: "Overflow & Clipping",
    2: "Overlap & Bounds",
    3: "Breathing Room",
    4: "Heading-Desc Gap",
    5: "Button Chrome Leak",
    6: "Select & String Hygiene",
    7: "Contrast & Errors",
    8: "Flex Column Squeeze",
}

DEFAULT_DIFF_THRESHOLD_PCT = 0.25
DEFAULT_CHANNEL_DELTA = 12


@dataclass
class LawViolation:
    law: int
    law_name: str
    severity: str  # "error" | "warn"
    message: str
    detail: dict[str, Any] = field(default_factory=dict)


@dataclass
class PanelAuditResult:
    panel_id: str
    root_selector: str
    theme: str
    viewport: str
    passed: bool
    violations: list[LawViolation] = field(default_factory=list)
    metrics: dict[str, Any] = field(default_factory=dict)
    console_errors: list[str] = field(default_factory=list)
    page_errors: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class VisualDiffResult:
    panel_id: str
    theme: str
    status: str  # "match" | "drift" | "new_baseline" | "updated_baseline"
    shot_path: str
    baseline_path: str
    diff_path: str | None
    diff_pct: float
    threshold_pct: float
    width: int
    height: int
    passed: bool

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class JourneyResult:
    vault_id: str
    passed: bool
    duration_s: float
    assertions: list[dict[str, Any]] = field(default_factory=list)
    audits: list[PanelAuditResult] = field(default_factory=list)
    diffs: list[VisualDiffResult] = field(default_factory=list)
    logs: list[str] = field(default_factory=list)
    error: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class PreflightReport:
    run_id: str
    timestamp: str
    suite: str
    passed: bool
    golden_integrity: dict[str, dict[str, Any]] = field(default_factory=dict)
    journeys: list[JourneyResult] = field(default_factory=list)
    summary: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


_AUDIT_JS = r"""
({ rootSel, opts }) => {
    const root = document.querySelector(rootSel);
    if (!root) {
        return { missing: true, violations: [], metrics: {} };
    }

    const violations = [];
    const metrics = {
        interactiveCount: 0,
        selectCount: 0,
        headingCount: 0,
        contrastSampled: 0,
        minContrast: null,
        maxHeadingGapPx: 0,
    };

    const allowHorizScroll = Boolean(opts && opts.allow_horizontal_scroll);
    const skipLaws = new Set((opts && opts.skip_laws) || []);
    const ignoreStrings = new Set((opts && opts.ignore_strings) || []);
    const minContrastThreshold = (opts && typeof opts.min_contrast === 'number') ? opts.min_contrast : 3.0;
    const isFloatingHint = opts && typeof opts.is_floating === 'boolean' ? opts.is_floating : null;

    const addV = (law, severity, message, detail = {}) => {
        if (skipLaws.has(law)) return;
        violations.push({ law, severity, message, detail });
    };

    const isVisible = (el) => {
        if (!el || !el.isConnected) return false;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') <= 0.02) {
            return false;
        }
        const r = el.getBoundingClientRect();
        return r.width > 0.5 && r.height > 0.5;
    };

    const rootRect = root.getBoundingClientRect();
    const rootCs = getComputedStyle(root);
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const parseRgba = (str) => {
        if (!str || str === 'transparent') return [0, 0, 0, 0];
        const m = str.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)/i);
        if (!m) return null;
        return [
            parseFloat(m[1]),
            parseFloat(m[2]),
            parseFloat(m[3]),
            m[4] === undefined ? 1 : parseFloat(m[4]),
        ];
    };

    const blendOver = (fg, bg) => {
        const a = fg[3] + bg[3] * (1 - fg[3]);
        if (a <= 0) return [255, 255, 255, 1];
        return [
            (fg[0] * fg[3] + bg[0] * bg[3] * (1 - fg[3])) / a,
            (fg[1] * fg[3] + bg[1] * bg[3] * (1 - fg[3])) / a,
            (fg[2] * fg[3] + bg[2] * bg[3] * (1 - fg[3])) / a,
            a,
        ];
    };

    const resolveBgColor = (el) => {
        const layers = [];
        let cur = el;
        while (cur && cur.nodeType === 1) {
            const c = parseRgba(getComputedStyle(cur).backgroundColor);
            if (c && c[3] > 0.001) {
                layers.push(c);
                if (c[3] >= 0.999) break;
            }
            cur = cur.parentElement;
        }
        const isDark = document.body.classList.contains('theme-dark');
        let acc = isDark ? [30, 30, 30, 1] : [255, 255, 255, 1];
        for (let i = layers.length - 1; i >= 0; i--) {
            acc = blendOver(layers[i], acc);
        }
        return acc;
    };

    const relLum = (rgb) => {
        const lin = (c) => {
            const s = c / 255;
            return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
    };

    const contrastRatio = (c1, c2) => {
        const l1 = relLum(c1);
        const l2 = relLum(c2);
        const hi = Math.max(l1, l2);
        const lo = Math.min(l1, l2);
        return (hi + 0.05) / (lo + 0.05);
    };

    const inScrollableAncestor = (el, stopAt) => {
        let cur = el.parentElement;
        while (cur && cur !== stopAt) {
            const cs = getComputedStyle(cur);
            if (
                (cs.overflowX === 'auto' || cs.overflowX === 'scroll') &&
                cur.getAttribute('role') !== 'tablist' &&
                !cur.classList.contains('pf-set-tabs')
            ) {
                return true;
            }
            cur = cur.parentElement;
        }
        return false;
    };

    const interactiveSel = 'button, [role="tab"], input, select, a';
    const interactiveEls = Array.from(root.querySelectorAll(interactiveSel)).filter(isVisible);
    metrics.interactiveCount = interactiveEls.length;

    // ── Law 1: Zero Clipping / Horizontal Overflow ──
    if (!allowHorizScroll) {
        // Only check scrollWidth on containers that clip or have no hidden ::after tooltips
        const hasTooltipPseudo = Boolean(root.querySelector('[data-tip]'));
        const rootOverflowX = root.scrollWidth - root.clientWidth;
        if (
            rootOverflowX > 2 &&
            rootCs.overflowX !== 'auto' &&
            rootCs.overflowX !== 'scroll' &&
            !(hasTooltipPseudo && rootCs.overflowX === 'visible')
        ) {
            addV(1, 'error', `Root horizontal overflow: scrollWidth=${root.scrollWidth} > clientWidth=${root.clientWidth}`, {
                rootScrollW: root.scrollWidth,
                rootClientW: root.clientWidth,
            });
        }
        for (const el of interactiveEls) {
            if (inScrollableAncestor(el, root)) continue;
            const r = el.getBoundingClientRect();
            const clipLimit = rootRect.right + 2;
            if (r.right > clipLimit) {
                addV(1, 'error', `Interactive element clipped on right: "${(el.innerText || el.getAttribute('aria-label') || el.tagName).trim().slice(0, 32)}"`, {
                    tag: el.tagName,
                    cls: String(el.className || '').slice(0, 60),
                    elRight: Math.round(r.right * 10) / 10,
                    rootRight: Math.round(rootRect.right * 10) / 10,
                });
            }
        }
        const tablists = Array.from(root.querySelectorAll('[role="tablist"], .pf-set-tabs')).filter(isVisible);
        if (root.getAttribute('role') === 'tablist' || root.classList.contains('pf-set-tabs')) {
            tablists.unshift(root);
        }
        for (const tl of tablists) {
            const tRect = tl.getBoundingClientRect();
            const tlCs = getComputedStyle(tl);
            const tlHasTips = Boolean(tl.querySelector('[data-tip]'));
            if (tl.scrollWidth > tl.clientWidth + 2 && !(tlHasTips && tlCs.overflowX === 'visible')) {
                addV(1, 'error', `Tablist horizontal overflow: scrollWidth=${tl.scrollWidth} > clientWidth=${tl.clientWidth}`, {
                    cls: String(tl.className || '').slice(0, 60),
                    scrollW: tl.scrollWidth,
                    clientW: tl.clientWidth,
                });
            }
            for (const ch of Array.from(tl.querySelectorAll('[role="tab"], button')).filter(isVisible)) {
                const cr = ch.getBoundingClientRect();
                if (cr.right > tRect.right + 2) {
                    addV(1, 'error', `Tab clipped inside tablist: "${(ch.innerText || '').trim().slice(0, 24)}"`, {
                        childRight: Math.round(cr.right * 10) / 10,
                        tablistRight: Math.round(tRect.right * 10) / 10,
                    });
                }
            }
        }
    }

    // ── Law 2: Zero Sibling Overlap & Viewport / Status-Bar Bounds ──
    const byParent = new Map();
    for (const el of interactiveEls) {
        const p = el.parentElement;
        if (!p) continue;
        if (!byParent.has(p)) byParent.set(p, []);
        byParent.get(p).push(el);
    }
    for (const [parent, group] of byParent.entries()) {
        if (group.length < 2) continue;
        for (let i = 0; i < group.length; i++) {
            const a = group[i];
            const ar = a.getBoundingClientRect();
            for (let j = i + 1; j < group.length; j++) {
                const b = group[j];
                if (a.contains(b) || b.contains(a)) continue;
                const br = b.getBoundingClientRect();
                const ix = Math.max(0, Math.min(ar.right, br.right) - Math.max(ar.left, br.left));
                const iy = Math.max(0, Math.min(ar.bottom, br.bottom) - Math.max(ar.top, br.top));
                const area = ix * iy;
                if (area > 4) {
                    addV(2, 'error', `Interactive siblings overlap (${Math.round(area)}px^2)`, {
                        parentCls: String(parent.className || '').slice(0, 50),
                        aText: (a.innerText || a.getAttribute('aria-label') || a.tagName).trim().slice(0, 24),
                        bText: (b.innerText || b.getAttribute('aria-label') || b.tagName).trim().slice(0, 24),
                        area: Math.round(area * 10) / 10,
                    });
                }
            }
        }
    }

    const isFloating = isFloatingHint !== null
        ? isFloatingHint
        : (
            rootCs.position === 'fixed' ||
            rootCs.position === 'absolute' ||
            root.matches('.pf-orb-popover, .pf-orb-drawer, .pf-status-popover, .modal, .modal-container')
        );

    if (isFloating) {
        if (rootRect.left < -1 || rootRect.right > vw + 1 || rootRect.top < -1 || rootRect.bottom > vh + 1) {
            addV(2, 'error', `Floating panel escapes viewport (${Math.round(rootRect.left)},${Math.round(rootRect.top)} - ${Math.round(rootRect.right)},${Math.round(rootRect.bottom)} vs ${vw}x${vh})`, {
                rect: {
                    left: Math.round(rootRect.left),
                    top: Math.round(rootRect.top),
                    right: Math.round(rootRect.right),
                    bottom: Math.round(rootRect.bottom),
                },
                vw,
                vh,
            });
        }
        const statusBar = document.querySelector('.status-bar');
        const isModal = Boolean(root.closest('.modal-container') || root.matches('.modal, .modal-container'));
        if (statusBar && isVisible(statusBar) && !isModal) {
            const sbRect = statusBar.getBoundingClientRect();
            const horizOverlap = Math.min(rootRect.right, sbRect.right) - Math.max(rootRect.left, sbRect.left);
            if (horizOverlap > 2 && rootRect.bottom > sbRect.top + 2) {
                addV(2, 'error', `Floating popover covers .status-bar (bottom=${Math.round(rootRect.bottom)} > statusBar.top=${Math.round(sbRect.top)})`, {
                    rootBottom: Math.round(rootRect.bottom),
                    statusBarTop: Math.round(sbRect.top),
                });
            }
        }
    } else if (!opts.allow_orb_overlay) {
        // Cross-root fixed-overlay occlusion check (Law 2b):
        // Ensure visible fixed PaperForge overlays (.pf-orb-root / .pf-orb-popover) do not
        // obscure clickable controls inside non-floating views at rest.
        const fixedOverlays = Array.from(
            document.querySelectorAll('.pf-orb-root, .pf-orb-popover, .pf-orb-drawer')
        ).filter((ov) => isVisible(ov) && !root.contains(ov) && !ov.contains(root));
        for (const ov of fixedOverlays) {
            const ovRect = ov.getBoundingClientRect();
            for (const el of interactiveEls) {
                const er = el.getBoundingClientRect();
                const ix = Math.max(0, Math.min(er.right, ovRect.right) - Math.max(er.left, ovRect.left));
                const iy = Math.max(0, Math.min(er.bottom, ovRect.bottom) - Math.max(er.top, ovRect.top));
                const interArea = ix * iy;
                const elArea = Math.max(1, er.width * er.height);
                if (interArea / elArea >= 0.25 && interArea > 24) {
                    addV(2, 'error', `Fixed overlay occludes interactive element: "${(el.innerText || el.getAttribute('aria-label') || el.tagName).trim().slice(0, 28)}"`, {
                        overlayCls: String(ov.className || '').slice(0, 50),
                        elCls: String(el.className || '').slice(0, 50),
                        occludedPct: Math.round((interArea / elArea) * 100),
                    });
                }
            }
        }
    }

    // ── Law 3: Minimum Breathing Room ──
    const cardSel = '.pf-orb-drawer, .pf-set-card, .pf-cc-module-list, .modal';
    const cardEls = [];
    if (root.matches(cardSel)) cardEls.push(root);
    for (const c of root.querySelectorAll(cardSel)) {
        if (isVisible(c)) cardEls.push(c);
    }
    for (const card of cardEls) {
        const cs = getComputedStyle(card);
        const padTop = parseFloat(cs.paddingTop || '0');
        const padLeft = parseFloat(cs.paddingLeft || '0');
        if (padTop >= 8 && padLeft >= 8) continue;

        const cRect = card.getBoundingClientRect();
        const children = Array.from(card.children).filter(isVisible);
        let minTop = Infinity;
        let minLeft = Infinity;
        let allChildrenPadded = children.length > 0;
        for (const ch of children) {
            const cr = ch.getBoundingClientRect();
            const ccs = getComputedStyle(ch);
            const chPadTop = parseFloat(ccs.paddingTop || '0');
            const chPadLeft = parseFloat(ccs.paddingLeft || '0');
            if (chPadTop < 6 || chPadLeft < 8) {
                allChildrenPadded = false;
            }
            minTop = Math.min(minTop, cr.top - cRect.top);
            minLeft = Math.min(minLeft, cr.left - cRect.left);
        }
        const insetOk = (children.length > 0 && minTop >= 6 && minLeft >= 6) || allChildrenPadded;
        if (!insetOk) {
            addV(3, 'error', `Insufficient breathing room on ${card.className || card.tagName} (padTop=${padTop}, padLeft=${padLeft})`, {
                cls: String(card.className || '').slice(0, 60),
                padTop: Math.round(padTop * 10) / 10,
                padLeft: Math.round(padLeft * 10) / 10,
                minChildTop: Number.isFinite(minTop) ? Math.round(minTop * 10) / 10 : null,
                minChildLeft: Number.isFinite(minLeft) ? Math.round(minLeft * 10) / 10 : null,
            });
        }
    }

    // ── Law 4: No Giant Heading-to-Description Voids ──
    const headings = Array.from(root.querySelectorAll('h2, h3, h4')).filter(isVisible);
    metrics.headingCount = headings.length;
    for (const h of headings) {
        let next = h.nextElementSibling;
        while (next && !isVisible(next)) next = next.nextElementSibling;
        if (!next) continue;
        const matchesDesc = next.matches('p, .setting-item-description');
        if (!matchesDesc) continue;
        const hr = h.getBoundingClientRect();
        const nr = next.getBoundingClientRect();
        const gap = nr.top - hr.bottom;
        if (gap > metrics.maxHeadingGapPx) {
            metrics.maxHeadingGapPx = Math.round(gap * 10) / 10;
        }
        if (gap > 24) {
            addV(4, 'error', `Heading-to-description void too large (${Math.round(gap * 10) / 10}px > 24px)`, {
                heading: (h.innerText || '').trim().slice(0, 40),
                gapPx: Math.round(gap * 10) / 10,
            });
        }
    }

    // ── Law 5: No Naked Obsidian Default <button> Chrome Leak ──
    const compactSel = '.pf-orb-drawer, .pf-orb-capsule';
    const compactContainers = [];
    if (root.matches(compactSel)) compactContainers.push(root);
    for (const cc of root.querySelectorAll(compactSel)) {
        if (isVisible(cc)) compactContainers.push(cc);
    }
    const seenBtns = new Set();
    for (const cc of compactContainers) {
        for (const btn of Array.from(cc.querySelectorAll('button')).filter(isVisible)) {
            if (seenBtns.has(btn)) continue;
            seenBtns.add(btn);
            const r = btn.getBoundingClientRect();
            const cs = getComputedStyle(btn);
            if (r.height > 38) {
                addV(5, 'error', `Oversized <button> inside compact surface (${Math.round(r.height)}px > 38px): "${(btn.innerText || '').trim().slice(0, 24)}"`, {
                    cls: String(btn.className || '').slice(0, 60),
                    height: Math.round(r.height * 10) / 10,
                });
            }
            const bs = cs.boxShadow || '';
            if (bs && bs !== 'none' && !bs.includes('inset')) {
                const rgbaMatch = bs.match(/rgba?\(\s*[\d.]+[,\s]+[\d.]+[,\s]+[\d.]+(?:\s*[,/]\s*([\d.]+))?\s*\)/i);
                const alpha = rgbaMatch ? (rgbaMatch[1] === undefined ? 1 : parseFloat(rgbaMatch[1])) : 0;
                const offsetParts = bs.replace(/rgba?\([^)]+\)/gi, '').match(/-?[\d.]+px/g) || [];
                const blurPx = offsetParts.length >= 3 ? Math.abs(parseFloat(offsetParts[2])) : 0;
                if (alpha >= 0.14 && blurPx >= 3) {
                    addV(5, 'error', `Heavy drop-shadow button chrome leak inside compact surface: "${(btn.innerText || '').trim().slice(0, 24)}"`, {
                        cls: String(btn.className || '').slice(0, 60),
                        boxShadow: bs.slice(0, 80),
                    });
                }
            }
        }
    }

    // ── Law 6: Zero Duplicate <select> Options & Zero Dirty Strings ──
    const selects = Array.from(root.querySelectorAll('select')).filter(isVisible);
    metrics.selectCount = selects.length;
    for (const sel of selects) {
        const labels = Array.from(sel.options).map((o) => (o.textContent || '').trim());
        const seen = new Set();
        const dupes = [];
        for (const lbl of labels) {
            if (seen.has(lbl)) dupes.push(lbl);
            seen.add(lbl);
        }
        if (dupes.length > 0) {
            addV(6, 'error', `Duplicate <select> option labels (${dupes.length}) on ${sel.getAttribute('data-pf-testid') || sel.name || 'select'}`, {
                testid: sel.getAttribute('data-pf-testid') || '',
                duplicates: dupes.slice(0, 8),
                totalOptions: labels.length,
            });
        }
    }

    const visibleText = root.innerText || '';
    const dirtyTokens = ['[object Object]', 'undefined', 'NaN'];
    for (const tok of dirtyTokens) {
        if (ignoreStrings.has(tok)) continue;
        const reTok = tok === 'NaN' ? /\bNaN\b/ : (tok === 'undefined' ? /\bundefined\b/ : null);
        const found = reTok ? reTok.test(visibleText) : visibleText.includes(tok);
        if (found) {
            addV(6, 'error', `Dirty string leak detected: ${tok}`, { token: tok });
        }
    }
    const i18nLeakRegex = /\b(?:cc_[a-z_]+|dash_[a-z_]+|pf_[a-z_]+_[a-z_]+)\b/g;
    const leakedKeys = [];
    let m;
    while ((m = i18nLeakRegex.exec(visibleText)) !== null) {
        if (!ignoreStrings.has(m[0]) && !leakedKeys.includes(m[0])) {
            leakedKeys.push(m[0]);
        }
        if (leakedKeys.length >= 10) break;
    }
    if (leakedKeys.length > 0) {
        addV(6, 'error', `Raw i18n key leak detected: ${leakedKeys.join(', ')}`, { leakedKeys });
    }

    // ── Law 7: Text Contrast Check ──
    const textWalker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    let node;
    let lowestContrast = Infinity;
    let contrastViolations = 0;
    while ((node = textWalker.nextNode()) !== null) {
        const txt = (node.nodeValue || '').trim();
        if (txt.length < 2) continue;
        const el = node.parentElement;
        if (!el || !isVisible(el)) continue;
        if (el.matches('script, style, option, svg, svg *')) continue;
        if (el.closest('button:disabled, input:disabled, select:disabled, [aria-disabled="true"], .is-disabled')) continue;
        const cs = getComputedStyle(el);
        const fontSize = parseFloat(cs.fontSize || '14');
        if (fontSize < 9) continue;
        const fg = parseRgba(cs.color);
        if (!fg || fg[3] < 0.25) continue;
        const bg = resolveBgColor(el);
        const effFg = fg[3] < 0.999 ? blendOver(fg, bg) : fg;
        const ratio = contrastRatio(effFg, bg);
        metrics.contrastSampled += 1;
        if (ratio < lowestContrast) lowestContrast = ratio;
        if (ratio < minContrastThreshold && contrastViolations < 8) {
            contrastViolations += 1;
            addV(7, 'error', `Low contrast ${ratio.toFixed(2)}:1 (< ${minContrastThreshold.toFixed(1)}:1) on "${txt.slice(0, 28)}"`, {
                ratio: Math.round(ratio * 100) / 100,
                text: txt.slice(0, 40),
                color: cs.color,
                bg: `rgb(${Math.round(bg[0])},${Math.round(bg[1])},${Math.round(bg[2])})`,
                cls: String(el.className || '').slice(0, 50),
            });
        }
    }
    if (Number.isFinite(lowestContrast)) {
        metrics.minContrast = Math.round(lowestContrast * 100) / 100;
    }

    // ── Law 8: Zero Flex Column Squeeze / Narrow-Column Text Crush ──
    const flexContainers = Array.from(root.querySelectorAll('div, header, section, p, span')).filter((el) => {
        if (!isVisible(el)) return false;
        const cs = getComputedStyle(el);
        return (cs.display === 'flex' || cs.display === 'inline-flex') && cs.flexDirection === 'row';
    });
    let squeezeViolations = 0;
    for (const fc of flexContainers) {
        if (squeezeViolations >= 6) break;
        const fcRect = fc.getBoundingClientRect();
        if (fcRect.width < 220) continue;
        const kids = Array.from(fc.children).filter(isVisible);
        if (kids.length < 2) continue;
        const widest = Math.max(...kids.map((k) => k.getBoundingClientRect().width));
        if (widest < fcRect.width * 0.35) continue;
        for (const kid of kids) {
            if (kid.matches('button, input, select, svg, img')) continue;
            const txt = (kid.innerText || '').trim();
            if (txt.length < 18) continue;
            const kr = kid.getBoundingClientRect();
            const kcs = getComputedStyle(kid);
            const lh = parseFloat(kcs.lineHeight) || (parseFloat(kcs.fontSize || '13') * 1.4);
            const lines = kr.height / Math.max(10, lh);
            if (kr.width < 115 && lines >= 2.8) {
                squeezeViolations += 1;
                addV(8, 'error', `Flex column squeeze (${Math.round(kr.width)}px wide, ~${lines.toFixed(1)} lines): "${txt.slice(0, 32)}"`, {
                    parentCls: String(fc.className || '').slice(0, 50),
                    childCls: String(kid.className || '').slice(0, 50),
                    widthPx: Math.round(kr.width),
                    heightPx: Math.round(kr.height),
                    estLines: Math.round(lines * 10) / 10,
                    containerWidthPx: Math.round(fcRect.width),
                });
                break;
            }
        }
    }

    return { missing: false, violations, metrics };
}
"""


def verify_pixel_diff_detector(tmp_dir: Path) -> bool:
    """Self-test proving the Pillow pixel-diff detector catches synthetic drift."""
    tmp_dir.mkdir(parents=True, exist_ok=True)
    base_p = tmp_dir / "_selftest_base.png"
    shift_p = tmp_dir / "_selftest_shift.png"
    diff_p = tmp_dir / "_selftest_diff.png"
    img_a = Image.new("RGB", (200, 120), (255, 255, 255))
    img_b = Image.new("RGB", (200, 120), (255, 255, 255))
    for y in range(30, 70):
        for x in range(20, 160):
            img_a.putpixel((x, y), (40, 40, 50))
            img_b.putpixel((x + 6, y + 4), (40, 40, 50))
    img_a.save(base_p)
    img_b.save(shift_p)
    same_pct, same_wrote, _, _ = _compute_image_diff(base_p, base_p, diff_p)
    drift_pct, drift_wrote, _, _ = _compute_image_diff(base_p, shift_p, diff_p)
    ok = (
        same_pct == 0.0
        and (not same_wrote)
        and drift_wrote
        and drift_pct > 2.0
        and diff_p.is_file()
    )
    for p in (base_p, shift_p, diff_p):
        try:
            p.unlink(missing_ok=True)
        except Exception:
            pass
    return ok


def inject_freeze_css(page: Page) -> None:
    """Inject deterministic animation/transition/caret freeze CSS into page."""
    page.evaluate(
        """(css) => {
            let style = document.getElementById('pf-preflight-freeze-css');
            if (!style) {
                style = document.createElement('style');
                style.id = 'pf-preflight-freeze-css';
                style.textContent = css;
                document.head.appendChild(style);
            }
        }""",
        FREEZE_CSS,
    )


def set_theme(page: Page, theme: str) -> None:
    """Switch Obsidian between light ('moonstone') and dark ('obsidian') themes."""
    dark = theme.lower() == "dark"
    target = "obsidian" if dark else "moonstone"
    page.evaluate(
        """(th) => {
            if (window.app && typeof window.app.changeTheme === 'function') {
                window.app.changeTheme(th);
            }
            document.body.classList.toggle('theme-dark', th === 'obsidian');
            document.body.classList.toggle('theme-light', th !== 'obsidian');
        }""",
        target,
    )
    page.wait_for_timeout(200)


def audit_panel_geometry(
    page: Page,
    root_selector: str,
    panel_id: str,
    opts: dict[str, Any] | None = None,
) -> PanelAuditResult:
    """Run universal 7-Law DOM geometry & hygiene audit on an open panel."""
    options = opts or {}
    theme = str(options.get("theme") or _detect_theme(page))
    vp = page.viewport_size or {"width": 0, "height": 0}
    vp_str = f"{vp.get('width', 0)}x{vp.get('height', 0)}"

    console_errors = list(options.get("console_errors") or [])
    page_errors = list(options.get("page_errors") or [])

    raw = page.evaluate(_AUDIT_JS, {"rootSel": root_selector, "opts": options})
    violations: list[LawViolation] = []

    if raw.get("missing"):
        violations.append(
            LawViolation(
                law=1,
                law_name=LAW_NAMES[1],
                severity="error",
                message=f"Panel root selector missing: {root_selector}",
                detail={"root_selector": root_selector},
            )
        )
    else:
        for item in raw.get("violations", []):
            law_num = int(item.get("law", 1))
            violations.append(
                LawViolation(
                    law=law_num,
                    law_name=LAW_NAMES.get(law_num, f"Law {law_num}"),
                    severity=str(item.get("severity", "error")),
                    message=str(item.get("message", "")),
                    detail=dict(item.get("detail") or {}),
                )
            )

    skip_laws = set(options.get("skip_laws") or [])
    if 7 not in skip_laws:
        for err in page_errors:
            violations.append(
                LawViolation(
                    law=7,
                    law_name=LAW_NAMES[7],
                    severity="error",
                    message=f"Uncaught pageerror: {err[:180]}",
                    detail={"kind": "pageerror", "error": err},
                )
            )
        for err in console_errors:
            violations.append(
                LawViolation(
                    law=7,
                    law_name=LAW_NAMES[7],
                    severity="error",
                    message=f"Fatal console error: {err[:180]}",
                    detail={"kind": "console.error", "error": err},
                )
            )

    passed = not any(v.severity == "error" for v in violations)
    return PanelAuditResult(
        panel_id=panel_id,
        root_selector=root_selector,
        theme=theme,
        viewport=vp_str,
        passed=passed,
        violations=violations,
        metrics=dict(raw.get("metrics") or {}),
        console_errors=console_errors,
        page_errors=page_errors,
    )


def _detect_theme(page: Page) -> str:
    try:
        is_dark = page.evaluate(
            "() => document.body.classList.contains('theme-dark')"
        )
        return "dark" if is_dark else "light"
    except Exception:
        return "light"


def _compute_image_diff(
    baseline_path: Path,
    current_path: Path,
    diff_path: Path,
    channel_delta: int = DEFAULT_CHANNEL_DELTA,
) -> tuple[float, bool, int, int]:
    """Compare baseline and current PNGs; write red diff heatmap if drift > 0."""
    with Image.open(baseline_path) as b_raw, Image.open(current_path) as c_raw:
        b_img = b_raw.convert("RGB")
        c_img = c_raw.convert("RGB")
        w = max(b_img.width, c_img.width)
        h = max(b_img.height, c_img.height)
        size_changed = (b_img.width != c_img.width) or (b_img.height != c_img.height)

        if size_changed:
            b_pad = Image.new("RGB", (w, h), (255, 0, 255))
            c_pad = Image.new("RGB", (w, h), (0, 255, 255))
            b_pad.paste(b_img, (0, 0))
            c_pad.paste(c_img, (0, 0))
            b_img, c_img = b_pad, c_pad

        diff_rgb = ImageChops.difference(b_img, c_img)
        r, g, b = diff_rgb.split()
        mask_r = r.point(lambda x: 255 if x > channel_delta else 0)
        mask_g = g.point(lambda x: 255 if x > channel_delta else 0)
        mask_b = b.point(lambda x: 255 if x > channel_delta else 0)
        mask = ImageChops.lighter(ImageChops.lighter(mask_r, mask_g), mask_b)

        total_px = max(1, w * h)
        changed_px = mask.histogram()[255]
        diff_pct = (changed_px / total_px) * 100.0

        if changed_px > 0:
            dim = ImageOps.grayscale(c_img).convert("RGB")
            dim = dim.point(lambda v: int(v * 0.45))
            red = Image.new("RGB", (w, h), (239, 68, 68))
            heatmap = Image.composite(red, dim, mask)
            diff_path.parent.mkdir(parents=True, exist_ok=True)
            heatmap.save(diff_path, format="PNG")
            wrote_diff = True
        else:
            wrote_diff = False

        return round(diff_pct, 4), wrote_diff, c_raw.width, c_raw.height


def capture_and_diff_panel(
    page: Page,
    locator_or_viewport: Locator | str | None,
    panel_id: str,
    theme: str,
    baselines_dir: Path,
    output_dir: Path,
    update_baselines: bool = False,
    threshold_pct: float = DEFAULT_DIFF_THRESHOLD_PCT,
) -> VisualDiffResult:
    """Capture deterministic PNG screenshot and compare against baseline."""
    inject_freeze_css(page)
    shots_dir = output_dir / "shots"
    diffs_dir = output_dir / "diffs"
    shots_dir.mkdir(parents=True, exist_ok=True)
    baselines_dir.mkdir(parents=True, exist_ok=True)

    fname = f"{panel_id}-{theme}.png"
    shot_path = shots_dir / fname
    baseline_path = baselines_dir / fname
    diff_path = diffs_dir / f"{panel_id}-{theme}-diff.png"

    if locator_or_viewport is None:
        page.screenshot(path=str(shot_path), animations="disabled")
    elif isinstance(locator_or_viewport, str):
        loc = page.locator(locator_or_viewport).first
        loc.screenshot(path=str(shot_path), animations="disabled")
    else:
        locator_or_viewport.screenshot(path=str(shot_path), animations="disabled")

    with Image.open(shot_path) as img:
        width, height = img.size

    if update_baselines or not baseline_path.is_file():
        status = "updated_baseline" if baseline_path.is_file() else "new_baseline"
        baseline_path.write_bytes(shot_path.read_bytes())
        return VisualDiffResult(
            panel_id=panel_id,
            theme=theme,
            status=status,
            shot_path=str(shot_path),
            baseline_path=str(baseline_path),
            diff_path=None,
            diff_pct=0.0,
            threshold_pct=threshold_pct,
            width=width,
            height=height,
            passed=True,
        )

    diff_pct, wrote_diff, width, height = _compute_image_diff(
        baseline_path, shot_path, diff_path, channel_delta=DEFAULT_CHANNEL_DELTA
    )
    is_drift = diff_pct > threshold_pct
    if not is_drift and diff_path.is_file():
        # Keep report directory clean when within tolerance
        diff_path.unlink(missing_ok=True)
        wrote_diff = False

    return VisualDiffResult(
        panel_id=panel_id,
        theme=theme,
        status="drift" if is_drift else "match",
        shot_path=str(shot_path),
        baseline_path=str(baseline_path),
        diff_path=str(diff_path) if wrote_diff else None,
        diff_pct=diff_pct,
        threshold_pct=threshold_pct,
        width=width,
        height=height,
        passed=not is_drift,
    )


class UIAuditor:
    """Stateful helper tracking errors, audits, and screenshots across a run."""

    def __init__(
        self,
        output_dir: Path,
        baselines_dir: Path | None = None,
        update_baselines: bool = False,
        diff_threshold_pct: float = DEFAULT_DIFF_THRESHOLD_PCT,
        ignore_console_patterns: list[str] | None = None,
    ) -> None:
        self.output_dir = Path(output_dir)
        self.baselines_dir = Path(baselines_dir) if baselines_dir else self.output_dir / "baselines"
        self.update_baselines = update_baselines
        self.diff_threshold_pct = diff_threshold_pct
        self.ignore_console_patterns = [
            re.compile(p) for p in (ignore_console_patterns or [])
        ]
        self._page_errors: list[str] = []
        self._console_errors: list[str] = []
        self._attached_page_ids: set[int] = set()
        self.audits: list[PanelAuditResult] = []
        self.diffs: list[VisualDiffResult] = []

    def attach_page(self, page: Page) -> None:
        pid = id(page)
        if pid in self._attached_page_ids:
            return
        self._attached_page_ids.add(pid)

        def _on_console(msg: Any) -> None:
            if msg.type != "error":
                return
            txt = str(msg.text or "")
            if any(rx.search(txt) for rx in self.ignore_console_patterns):
                return
            self._console_errors.append(txt)

        def _on_pageerror(exc: Any) -> None:
            txt = str(exc)
            if any(rx.search(txt) for rx in self.ignore_console_patterns):
                return
            self._page_errors.append(txt)

        page.on("console", _on_console)
        page.on("pageerror", _on_pageerror)
        try:
            inject_freeze_css(page)
        except Exception:
            pass

    def clear_errors(self) -> None:
        self._page_errors.clear()
        self._console_errors.clear()

    def get_errors(self) -> tuple[list[str], list[str]]:
        return list(self._page_errors), list(self._console_errors)

    def reset_journey_buffers(self) -> None:
        self.audits = []
        self.diffs = []
        self.clear_errors()

    def drain_journey_buffers(self) -> tuple[list[PanelAuditResult], list[VisualDiffResult]]:
        audits, diffs = list(self.audits), list(self.diffs)
        self.audits = []
        self.diffs = []
        return audits, diffs

    def audit(
        self,
        page: Page,
        root_selector: str,
        panel_id: str,
        opts: dict[str, Any] | None = None,
    ) -> PanelAuditResult:
        merged = dict(opts or {})
        merged.setdefault("console_errors", list(self._console_errors))
        merged.setdefault("page_errors", list(self._page_errors))
        res = audit_panel_geometry(page, root_selector, panel_id, merged)
        self.audits.append(res)
        return res

    def capture(
        self,
        page: Page,
        locator_or_viewport: Locator | str | None,
        panel_id: str,
        theme: str,
    ) -> VisualDiffResult:
        res = capture_and_diff_panel(
            page=page,
            locator_or_viewport=locator_or_viewport,
            panel_id=panel_id,
            theme=theme,
            baselines_dir=self.baselines_dir,
            output_dir=self.output_dir,
            update_baselines=self.update_baselines,
            threshold_pct=self.diff_threshold_pct,
        )
        self.diffs.append(res)
        return res

    def audit_and_capture(
        self,
        page: Page,
        root_selector: str,
        panel_id: str,
        theme: str,
        opts: dict[str, Any] | None = None,
        capture_target: Locator | str | None = None,
    ) -> tuple[PanelAuditResult, VisualDiffResult]:
        set_theme(page, theme)
        inject_freeze_css(page)
        audit_opts = dict(opts or {})
        audit_opts["theme"] = theme
        audit_res = self.audit(page, root_selector, panel_id, audit_opts)
        target = root_selector if capture_target is None else capture_target
        diff_res = self.capture(page, target, panel_id, theme)
        return audit_res, diff_res


def _rel_uri(target: str | None, base_dir: Path) -> str:
    if not target:
        return ""
    try:
        rel = os.path.relpath(Path(target).resolve(), base_dir.resolve())
        return rel.replace("\\", "/")
    except Exception:
        return Path(target).as_posix()


def generate_html_report(report: PreflightReport, out_html: Path) -> Path:
    """Generate crisp, self-contained HTML Visual Contact Sheet."""
    out_html = Path(out_html)
    out_html.parent.mkdir(parents=True, exist_ok=True)
    base_dir = out_html.parent

    total_journeys = len(report.journeys)
    passed_journeys = sum(1 for j in report.journeys if j.passed)
    total_panels = sum(len(j.audits) for j in report.journeys)
    total_violations = sum(
        sum(1 for v in a.violations if v.severity == "error")
        for j in report.journeys
        for a in j.audits
    )
    total_drifts = sum(
        1 for j in report.journeys for d in j.diffs if d.status == "drift"
    )
    golden_total = len(report.golden_integrity)
    golden_ok = sum(
        1 for info in report.golden_integrity.values() if info.get("untouched", False)
    )

    overall_badge_cls = "ok" if report.passed else "fail"
    overall_label = "ALL PASS" if report.passed else "FAILED"

    # Build gallery lookup indexed by (panel_id, theme)
    audit_map: dict[tuple[str, str], PanelAuditResult] = {}
    gallery_items: list[tuple[str, VisualDiffResult, PanelAuditResult | None]] = []
    for j in report.journeys:
        for a in j.audits:
            audit_map[(a.panel_id, a.theme)] = a
        for d in j.diffs:
            gallery_items.append((j.vault_id, d, audit_map.get((d.panel_id, d.theme))))

    # Journey log sections
    journey_blocks: list[str] = []
    for j in report.journeys:
        status_cls = "ok" if j.passed else "fail"
        status_txt = "PASS" if j.passed else "FAIL"
        assert_rows = []
        for a in j.assertions:
            a_ok = bool(a.get("passed"))
            a_cls = "ok" if a_ok else "fail"
            a_name = html.escape(str(a.get("name", "")))
            a_detail = html.escape(str(a.get("detail", "")))
            assert_rows.append(
                f"<li class='assert-row {a_cls}'>"
                f"<span class='pill {a_cls}'>{'PASS' if a_ok else 'FAIL'}</span>"
                f"<strong>{a_name}</strong>"
                f"<span class='muted'>{a_detail}</span>"
                f"</li>"
            )
        log_txt = html.escape("\n".join(j.logs)) if j.logs else "No log output."
        err_html = (
            f"<div class='err-box'>{html.escape(j.error)}</div>" if j.error else ""
        )
        v_count = sum(
            sum(1 for v in a.violations if v.severity == "error") for a in j.audits
        )
        d_count = sum(1 for d in j.diffs if d.status == "drift")
        journey_blocks.append(
            f"<details class='journey-card' {'open' if not j.passed else ''}>"
            f"<summary>"
            f"<span class='pill {status_cls}'>{status_txt}</span>"
            f"<span class='j-title'>{html.escape(j.vault_id)}</span>"
            f"<span class='j-meta'>{j.duration_s:.1f}s · {len(j.assertions)} assertions · "
            f"{len(j.audits)} panels · {v_count} violations · {d_count} drifts</span>"
            f"</summary>"
            f"<div class='j-body'>{err_html}"
            f"<ul class='assert-list'>{''.join(assert_rows)}</ul>"
            f"<pre class='log-pre'>{log_txt}</pre>"
            f"</div></details>"
        )

    # Visual gallery cards
    gallery_cards: list[str] = []
    for vault_id, d, a in gallery_items:
        has_violations = bool(a and any(v.severity == "error" for v in a.violations))
        is_drift = d.status == "drift"
        flags = ["all"]
        if has_violations:
            flags.append("violation")
        if is_drift:
            flags.append("drift")
        if has_violations or is_drift:
            flags.append("fail")

        law_pills = []
        if a:
            violated_laws = {v.law for v in a.violations if v.severity == "error"}
            for law_num in range(1, 8):
                cls = "fail" if law_num in violated_laws else "ok"
                law_pills.append(
                    f"<span class='law-pill {cls}' title='{html.escape(LAW_NAMES[law_num])}'>L{law_num}</span>"
                )
        v_details = ""
        if a and a.violations:
            v_lines = [
                f"<li><strong>L{v.law} ({html.escape(v.law_name)}):</strong> {html.escape(v.message)}</li>"
                for v in a.violations
            ]
            v_details = f"<ul class='v-list'>{''.join(v_lines)}</ul>"

        shot_rel = html.escape(_rel_uri(d.shot_path, base_dir))
        base_rel = html.escape(_rel_uri(d.baseline_path, base_dir))
        diff_rel = html.escape(_rel_uri(d.diff_path, base_dir))

        diff_badge_cls = "fail" if is_drift else ("warn" if "baseline" in d.status else "ok")
        if is_drift and d.diff_path:
            img_html = (
                f"<div class='triple-grid'>"
                f"<figure><img src='{base_rel}' alt='baseline' loading='lazy' class='zoomable'><figcaption>Baseline</figcaption></figure>"
                f"<figure><img src='{shot_rel}' alt='current' loading='lazy' class='zoomable'><figcaption>Current</figcaption></figure>"
                f"<figure><img src='{diff_rel}' alt='diff heatmap' loading='lazy' class='zoomable'><figcaption>Diff ({d.diff_pct:.2f}%)</figcaption></figure>"
                f"</div>"
            )
        else:
            img_html = (
                f"<div class='single-shot'>"
                f"<img src='{shot_rel}' alt='{html.escape(d.panel_id)} {html.escape(d.theme)}' loading='lazy' class='zoomable'>"
                f"</div>"
            )

        gallery_cards.append(
            f"<article class='shot-card' data-flags='{' '.join(flags)}'>"
            f"<header class='shot-head'>"
            f"<div><strong>{html.escape(d.panel_id)}</strong> "
            f"<span class='theme-chip {html.escape(d.theme)}'>{html.escape(d.theme)}</span> "
            f"<span class='muted small'>{html.escape(vault_id)}</span></div>"
            f"<div class='pill {diff_badge_cls}'>{html.escape(d.status)} · {d.diff_pct:.2f}%</div>"
            f"</header>"
            f"<div class='law-row'>{''.join(law_pills)}"
            f"<span class='muted small'>{d.width}×{d.height}px</span></div>"
            f"{img_html}{v_details}"
            f"</article>"
        )

    golden_chips = []
    for vid, info in report.golden_integrity.items():
        ok = bool(info.get("untouched", False))
        sha_short = html.escape(str(info.get("post_sha", ""))[:10])
        golden_chips.append(
            f"<span class='golden-chip {'ok' if ok else 'fail'}'>"
            f"{html.escape(vid)}: {'UNTOUCHED' if ok else 'MODIFIED'} ({sha_short})</span>"
        )

    doc = f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PaperForge Preflight Contact Sheet — {html.escape(report.run_id)}</title>
<style>
  :root {{
    --bg: #f6f7f9;
    --card: #ffffff;
    --ink: #111827;
    --muted: #6b7280;
    --border: #e5e7eb;
    --ok: #059669;
    --ok-bg: #ecfdf5;
    --fail: #dc2626;
    --fail-bg: #fef2f2;
    --warn: #d97706;
    --warn-bg: #fffbeb;
    --accent: #2563eb;
  }}
  * {{ box-sizing: border-box; }}
  body {{
    margin: 0;
    padding: 24px;
    font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg);
    color: var(--ink);
  }}
  .wrap {{ max-width: 1440px; margin: 0 auto; }}
  .banner {{
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 20px 24px;
    margin-bottom: 20px;
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 16px;
  }}
  .banner h1 {{ margin: 0 0 4px 0; font-size: 20px; }}
  .stats {{ display: flex; flex-wrap: wrap; gap: 12px; }}
  .stat {{
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 8px 14px;
    min-width: 108px;
  }}
  .stat .num {{ font-size: 20px; font-weight: 700; display: block; }}
  .stat .lbl {{ font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }}
  .pill {{
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
  }}
  .pill.ok {{ background: var(--ok-bg); color: var(--ok); border: 1px solid #a7f3d0; }}
  .pill.fail {{ background: var(--fail-bg); color: var(--fail); border: 1px solid #fecaca; }}
  .pill.warn {{ background: var(--warn-bg); color: var(--warn); border: 1px solid #fde68a; }}
  .golden-row {{ display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 20px; }}
  .golden-chip {{ font-size: 12px; padding: 4px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--card); font-family: ui-monospace, SFMono-Regular, monospace; }}
  .golden-chip.ok {{ color: var(--ok); border-color: #a7f3d0; background: var(--ok-bg); }}
  .golden-chip.fail {{ color: var(--fail); border-color: #fecaca; background: var(--fail-bg); }}
  h2 {{ font-size: 16px; margin: 24px 0 12px; }}
  .journey-card {{
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 12px;
    margin-bottom: 10px;
    overflow: hidden;
  }}
  .journey-card summary {{
    cursor: pointer;
    padding: 12px 16px;
    display: flex;
    align-items: center;
    gap: 10px;
    list-style: none;
  }}
  .j-title {{ font-weight: 600; }}
  .j-meta {{ color: var(--muted); font-size: 12px; margin-left: auto; }}
  .j-body {{ padding: 0 16px 16px; border-top: 1px solid var(--border); }}
  .assert-list {{ list-style: none; padding: 10px 0 0; margin: 0; display: grid; gap: 6px; }}
  .assert-row {{ display: flex; align-items: center; gap: 8px; font-size: 13px; }}
  .err-box {{ margin-top: 10px; padding: 10px; border-radius: 8px; background: var(--fail-bg); color: var(--fail); border: 1px solid #fecaca; font-family: ui-monospace, monospace; font-size: 12px; }}
  .log-pre {{ margin-top: 10px; background: #111827; color: #e5e7eb; padding: 10px 12px; border-radius: 8px; font-size: 11px; overflow-x: auto; max-height: 220px; }}
  .filters {{ display: flex; gap: 8px; margin-bottom: 12px; }}
  .filter-btn {{
    padding: 5px 12px; border-radius: 8px; border: 1px solid var(--border);
    background: var(--card); cursor: pointer; font-size: 12px; font-weight: 600;
  }}
  .filter-btn.active {{ background: var(--accent); color: #fff; border-color: var(--accent); }}
  .gallery {{
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(400px, 1fr));
    gap: 16px;
  }}
  .shot-card {{
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }}
  .shot-head {{ display: flex; justify-content: space-between; align-items: center; gap: 8px; }}
  .theme-chip {{ font-size: 10px; text-transform: uppercase; padding: 1px 6px; border-radius: 4px; border: 1px solid var(--border); }}
  .theme-chip.dark {{ background: #1f2937; color: #f9fafb; }}
  .theme-chip.light {{ background: #f3f4f6; color: #111827; }}
  .law-row {{ display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }}
  .law-pill {{ font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 4px; }}
  .law-pill.ok {{ background: var(--ok-bg); color: var(--ok); }}
  .law-pill.fail {{ background: var(--fail-bg); color: var(--fail); }}
  .single-shot {{ background: var(--bg); border-radius: 8px; padding: 8px; text-align: center; border: 1px solid var(--border); }}
  .single-shot img {{ max-width: 100%; max-height: 280px; border-radius: 4px; cursor: zoom-in; }}
  .triple-grid {{ display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }}
  .triple-grid figure {{ margin: 0; text-align: center; }}
  .triple-grid img {{ width: 100%; border-radius: 4px; border: 1px solid var(--border); cursor: zoom-in; }}
  .triple-grid figcaption {{ font-size: 11px; color: var(--muted); margin-top: 2px; }}
  .v-list {{ margin: 0; padding: 8px 12px 8px 24px; background: var(--fail-bg); border: 1px solid #fecaca; border-radius: 8px; font-size: 12px; color: var(--fail); }}
  .muted {{ color: var(--muted); }}
  .small {{ font-size: 11px; }}
  #lightbox {{
    display: none; position: fixed; inset: 0; background: rgba(0,0,0,.85);
    align-items: center; justify-content: center; z-index: 9999; padding: 24px; cursor: zoom-out;
  }}
  #lightbox.open {{ display: flex; }}
  #lightbox img {{ max-width: 96vw; max-height: 94vh; border-radius: 8px; background: #fff; }}
</style>
</head>
<body>
<div class="wrap">
  <section class="banner">
    <div>
      <h1>PaperForge 4-Vault Preflight Contact Sheet <span class="pill {overall_badge_cls}">{overall_label}</span></h1>
      <div class="muted small">Run {html.escape(report.run_id)} · {html.escape(report.timestamp)} · Suite: {html.escape(report.suite)}</div>
    </div>
    <div class="stats">
      <div class="stat"><span class="num">{passed_journeys}/{total_journeys}</span><span class="lbl">Vaults Pass</span></div>
      <div class="stat"><span class="num">{total_panels}</span><span class="lbl">Panels Audited</span></div>
      <div class="stat"><span class="num" style="color:{'var(--fail)' if total_violations else 'var(--ok)'}">{total_violations}</span><span class="lbl">7-Law Violations</span></div>
      <div class="stat"><span class="num" style="color:{'var(--fail)' if total_drifts else 'var(--ok)'}">{total_drifts}</span><span class="lbl">Visual Drifts</span></div>
      <div class="stat"><span class="num" style="color:{'var(--ok)' if golden_ok == golden_total else 'var(--fail)'}">{golden_ok}/{golden_total}</span><span class="lbl">Golden Integrity</span></div>
    </div>
  </section>

  <div class="golden-row">{''.join(golden_chips)}</div>

  <h2>Vault Journeys</h2>
  {''.join(journey_blocks)}

  <h2>Visual Gallery &amp; 7-Law Audit</h2>
  <div class="filters">
    <button class="filter-btn active" data-filter="all">All ({len(gallery_cards)})</button>
    <button class="filter-btn" data-filter="fail">Issues ({sum(1 for _, dd, aa in gallery_items if dd.status == "drift" or (aa and any(v.severity == "error" for v in aa.violations)))})</button>
    <button class="filter-btn" data-filter="violation">7-Law Violations ({total_violations})</button>
    <button class="filter-btn" data-filter="drift">Visual Drift ({total_drifts})</button>
  </div>
  <section class="gallery">{''.join(gallery_cards)}</section>
</div>

<div id="lightbox"><img src="" alt="zoom"></div>
<script>
  const lb = document.getElementById('lightbox');
  const lbImg = lb.querySelector('img');
  document.addEventListener('click', (e) => {{
    if (e.target.classList && e.target.classList.contains('zoomable')) {{
      lbImg.src = e.target.src;
      lb.classList.add('open');
    }} else if (e.target === lb || e.target === lbImg) {{
      lb.classList.remove('open');
    }}
  }});
  document.addEventListener('keydown', (e) => {{ if (e.key === 'Escape') lb.classList.remove('open'); }});
  for (const btn of document.querySelectorAll('.filter-btn')) {{
    btn.addEventListener('click', () => {{
      for (const b of document.querySelectorAll('.filter-btn')) b.classList.remove('active');
      btn.classList.add('active');
      const f = btn.dataset.filter;
      for (const card of document.querySelectorAll('.shot-card')) {{
        const flags = (card.dataset.flags || '').split(' ');
        card.style.display = (f === 'all' || flags.includes(f)) ? '' : 'none';
      }}
    }});
  }}
</script>
</body>
</html>
"""
    out_html.write_text(doc, encoding="utf-8")
    return out_html
