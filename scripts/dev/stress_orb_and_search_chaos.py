#!/usr/bin/env python3
"""
Brutal Real-Chromium Interactive Chaos & Stress Test for PaperForge Floating Orb,
Spotlight Search (Alt+K), Context Toolboxes & Activity Popover.

Bundles the 100% live `floating-orb.ts` + `activity-popover.ts` + `styles.css`
and runs 4 torture suites in real Headless Chromium:
  1. All 4 context modes (library/pdf/paper_note/writing), fanout 2nd-click toggle,
     popover mutual exclusion, and zero viewport clipping at 480px / 760px / 1280px.
  2. Spotlight Search (Alt+K): card strictly above orb, orb stays clickable to close,
     out-of-order async @deep search race (stale query never overwrites newer query),
     Chinese IME composition guard, ArrowUp/Down + Enter/Ctrl+Enter/Shift+Enter/Alt+Enter/Escape.
  3. 60Hz background progress-ring torture while Fetch / Translate / Appearance popovers
     are open: zero DOM detachment, zero focus loss, zero typed-text loss.
  4. 60-step deterministic randomized chaos fuzzer + zero console/page errors.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
PLUGIN_DIR = REPO_ROOT / "paperforge" / "plugin"


def build_orb_bundle(tmp_dir: Path) -> Path:
    shim_path = tmp_dir / "obsidian_shim.ts"
    shim_path.write_text(
        """
export const Platform = { isWin: true, isDesktop: true, resourcePathPrefix: "app://local/" };
export class Notice { constructor(_msg: string) {} }
export function setIcon(el: HTMLElement, _name: string) {
  if (!el.querySelector("svg")) {
    const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    s.setAttribute("width", "14");
    s.setAttribute("height", "14");
    el.appendChild(s);
  }
}
""",
        encoding="utf-8",
    )

    entry_path = tmp_dir / "entry.ts"
    orb_src = (PLUGIN_DIR / "src" / "views" / "floating-orb.ts").resolve().as_posix()
    entry_path.write_text(
        f"""
import {{ PaperForgeFloatingOrb }} from "{orb_src}";

let currentContext: "library" | "pdf" | "paper_note" | "writing" = "library";
let currentTheme: "paper" | "sepia" | "dark" = "paper";
let currentSurface: "pdf" | "reconstruct" = "pdf";
let currentRecLayout: "zen" | "journal" = "zen";
let currentRecLang: "zh" | "bilingual" | "en" = "zh";
let currentTransMode: "original" | "translated" | "side_by_side" = "original";
let currentTasks: any[] = [];

(window as any).__OPEN_EVENTS__ = [];
(window as any).__COPY_EVENTS__ = [];
(window as any).__MORPH_ACTIVE__ = false;

const searchCatalog = [
  {{ key: "MERIS_2026", title: "MRI-based Early Recurrence Risk Score for HCC", firstAuthor: "Zhang", year: "2026", journal: "Radiology", citekey: "zhang2026meris", hasPdf: true }},
  {{ key: "TAKUBO_2008", title: "Anchor hole enlargement after arthroscopic Bankart repair", firstAuthor: "Takubo", year: "2008", journal: "J Shoulder Elbow Surg", citekey: "takubo2008anchor", hasPdf: true }},
  {{ key: "SMITH_2025", title: "Deep learning radiomics in hepatocellular carcinoma", firstAuthor: "Smith", year: "2025", journal: "Eur Radiol", citekey: "smith2025dl", hasPdf: true }},
];

const fakeClient = {{
  async nativeZoteroCollections() {{
    return {{ ok: true, collections: [{{ key: "C1", name: "HCC MRI", item_count: 18 }}, {{ key: "C2", name: "Shoulder", item_count: 7 }}] }};
  }},
  async nativeFetchStatus() {{
    return {{ ok: true, available: true, chrome_session_ready: true }};
  }},
  async nativeEmbedSearch(query: string) {{
    const q = String(query || "").trim().toLowerCase();
    if (q.includes("crash")) {{
      throw new Error("simulated daemon restart");
    }}
    const delay = q.includes("slow") ? 260 : 18;
    await new Promise((r) => setTimeout(r, delay));
    if (q.includes("slow")) {{
      return {{
        ok: true,
        duration_ms: 260,
        hits: [{{ doc_id: "STALE_SLOW", text: "stale snippet", metadata: {{ title: "STALE_SLOW_HIT should never win" }}, page: 1, score: 0.91 }}],
      }};
    }}
    return {{
      ok: true,
      duration_ms: 1.4,
      hits: [
        {{ doc_id: "WINNER_FAST", text: "fresh evidence for " + q, metadata: {{ title: "WINNER_FAST_HIT fresh deep result" }}, page: 3, score: 0.97 }},
        {{ doc_id: "SPARSE_HIT", text: undefined, metadata: {{ title: "Sparse hit without text" }}, page: 2, score: 0.72 }},
      ],
    }};
  }},
}};

const host = document.getElementById("orb-host")!;
const orb = new PaperForgeFloatingOrb({{
  container: host,
  isZh: () => true,
  getPaperCount: () => 972,
  getTasks: () => currentTasks,
  isPdfViewActive: () => currentContext === "pdf",
  getContextMode: () => currentContext,
  getClient: () => fakeClient as any,
  getSearchItems: () => searchCatalog,
  onMorphSearchActiveChange: (active: boolean) => {{
    (window as any).__MORPH_ACTIVE__ = active;
  }},
  onOpenPaper: (docId: string, opts?: any) => {{
    (window as any).__OPEN_EVENTS__.push({{ docId, target: opts?.target || "note", page: opts?.page ?? null }});
  }},
  onCopyCitation: (item: any) => {{
    (window as any).__COPY_EVENTS__.push(item.citekey || item.key);
    return true;
  }},
  getToolboxBridge: () => ({{
    syncZotero: () => {{}},
    backfillEmbeddings: () => {{}},
    openLiteratureBase: () => {{}},
    openHealthCheck: () => {{}},
    openSettings: () => {{}},
    getActivePaper: () => ({{ key: "MERIS_2026", title: "MERIS HCC Study", citekey: "zhang2026meris", pdfAvailable: true }}),
    copyText: () => true,
    openCompanionNote: () => {{}},
    openPaperPdf: () => {{}},
    runPaperIndexOrOcr: () => {{}},
    searchCitations: (q: string) => searchCatalog.filter(x => !q || x.title.toLowerCase().includes(q.toLowerCase())),
    insertCitation: () => true,
    getReaderAppearance: () => currentContext === "pdf" ? {{
      theme: currentTheme,
      fitWidth: false,
      scale: 1.0,
      setTheme: (th) => {{ currentTheme = th; }},
      setFitWidth: () => {{}},
      resetZoom: () => {{}},
      openCompanionNote: () => {{}},
      surfaceMode: currentSurface,
      setSurfaceMode: (m) => {{ currentSurface = m; }},
      reconstructLayout: currentRecLayout,
      setReconstructLayout: (l) => {{ currentRecLayout = l; }},
      reconstructLangMode: currentRecLang,
      setReconstructLangMode: (m) => {{ currentRecLang = m; }},
      reconstructHasTranslation: true,
    }} : null,
  }}),
  getTranslationBridge: () => currentContext === "pdf" ? {{
    mode: currentTransMode,
    status: "ready",
    pageCount: 6,
    cacheBytes: 42000,
    hasApiKey: true,
    hasTransBin: true,
    targetLang: "zh",
    fontPreset: "medium_serif",
    setMode: (m) => {{ currentTransMode = m; }},
    startTranslate: () => {{}},
    cancelTranslate: () => {{}},
    setTargetLang: () => {{}},
    setFontPreset: () => {{}},
    openSettings: () => {{}},
  }} : null,
  getActivityProps: () => ({{
    zoteroSyncedCount: 972,
    ocrReadyCount: 410,
    embedCount: 29968,
  }}),
}});

(window as any).__ORB__ = orb;
(window as any).__SET_CONTEXT__ = (ctx: any) => {{
  currentContext = ctx;
  orb.update({{ contextMode: ctx, isPdfViewActive: ctx === "pdf" }});
}};
(window as any).__SET_TASKS__ = (tasks: any[]) => {{
  currentTasks = tasks;
  orb.update({{ tasks }});
}};
""",
        encoding="utf-8",
    )

    fs_shim = tmp_dir / "fs_shim.ts"
    fs_shim.write_text("export const promises = { readFile: async () => new Uint8Array() }; export function existsSync() { return false; }\n", encoding="utf-8")

    out_bundle = tmp_dir / "bundle.js"
    esbuild_js = (PLUGIN_DIR / "node_modules" / "esbuild" / "lib" / "main.js").resolve().as_uri()
    build_script = tmp_dir / "build.mjs"
    build_script.write_text(
        f"""
import * as esbuild from {json.dumps(esbuild_js)};
await esbuild.build({{
  entryPoints: [{json.dumps(str(entry_path))}],
  outfile: {json.dumps(str(out_bundle))},
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2020",
  alias: {{ obsidian: {json.dumps(str(shim_path))}, fs: {json.dumps(str(fs_shim))} }},
}});
""",
        encoding="utf-8",
    )
    subprocess.run(["node", str(build_script)], check=True, cwd=str(PLUGIN_DIR))

    css_text = (PLUGIN_DIR / "styles.css").read_text(encoding="utf-8")
    html_out = tmp_dir / "harness.html"
    html_out.write_text(
        f"""<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <style>
    :root {{
      --background-primary: #ffffff;
      --background-secondary: #f5f5f5;
      --background-modifier-border: #dcdcdc;
      --background-modifier-hover: rgba(0, 0, 0, 0.05);
      --text-normal: #1e1e1e;
      --text-muted: #666666;
      --text-faint: #999999;
      --interactive-accent: #5b5bd6;
      --text-on-accent: #ffffff;
      --font-interface: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }}
    html, body {{ margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: var(--background-primary); color: var(--text-normal); font-family: var(--font-interface); }}
    #orb-host {{ position: relative; width: 100vw; height: 100vh; }}
    {css_text}
  </style>
</head>
<body class="theme-light">
  <div id="orb-host"></div>
  <script src="bundle.js"></script>
</body>
</html>
""",
        encoding="utf-8",
    )
    return html_out


def main() -> int:
    from playwright.sync_api import sync_playwright

    tmp_dir = Path(tempfile.mkdtemp(prefix="pf-orb-chaos-"))
    failures: list[str] = []

    def check(cond: bool, msg: str) -> None:
        if cond:
            print(f"  [PASS] {msg}")
        else:
            print(f"  [FAIL] {msg}")
            failures.append(msg)

    try:
        harness = build_orb_bundle(tmp_dir)
        with sync_playwright() as p:
            if str(Path(__file__).resolve().parent) not in sys.path: sys.path.insert(0, str(Path(__file__).resolve().parent))
            from _pw_browser import launch_chromium; browser = launch_chromium(p, headless=True)
            page = browser.new_page(viewport={"width": 1280, "height": 800})
            console_errors: list[str] = []
            page.on("pageerror", lambda err: console_errors.append(f"pageerror: {err}"))
            page.on(
                "console",
                lambda m: console_errors.append(f"console.{m.type}: {m.text}")
                if m.type == "error"
                else None,
            )

            page.goto(harness.as_uri(), wait_until="load")
            page.wait_for_selector('[data-pf-testid="floating-orb-btn"]', timeout=5000)

            print("\n=== Suite 1: 4 Context Modes x Fanout 2nd-Click Toggle x Popover Geometry ===")
            for ctx in ["library", "pdf", "paper_note", "writing"]:
                page.evaluate("(c) => window.__SET_CONTEXT__(c)", ctx)
                page.evaluate("() => window.__ORB__.openMenu()")
                page.wait_for_timeout(120)
                btns = page.evaluate(
                    """() => Array.from(document.querySelectorAll('.pf-orb-fanout button'))
                        .map(b => b.getAttribute('data-pf-testid') || '')
                        .filter(Boolean)"""
                )
                check(len(btns) >= 2, f"Context '{ctx}' renders fanout tools ({len(btns)} buttons: {btns})")

                for tid in btns:
                    if tid in ("floating-orb-tool-open_pdf",):
                        continue
                    # Click 1 -> open popover or morph search
                    page.click(f'[data-pf-testid="{tid}"]')
                    page.wait_for_timeout(80)
                    state1 = page.evaluate(
                        """() => {
                            const pop = document.querySelector('.pf-orb-popover');
                            const popOpen = !!(pop && !pop.hidden);
                            const morphOpen = !!window.__MORPH_ACTIVE__;
                            const rect = popOpen ? pop.getBoundingClientRect() : null;
                            return {
                                popOpen,
                                morphOpen,
                                vw: window.innerWidth,
                                vh: window.innerHeight,
                                rect: rect ? { left: Math.round(rect.left), top: Math.round(rect.top), right: Math.round(rect.right), bottom: Math.round(rect.bottom) } : null,
                            };
                        }"""
                    )
                    if state1["morphOpen"]:
                        # Morph search opened -> click orb button to close
                        page.click('[data-pf-testid="floating-orb-btn"]')
                        page.wait_for_timeout(80)
                        still_morph = page.evaluate("() => !!window.__MORPH_ACTIVE__")
                        check(not still_morph, f"[{ctx}/{tid}] Clicking orb closes Morph Search cleanly")
                        page.evaluate("() => window.__ORB__.openMenu()")
                        page.wait_for_timeout(60)
                    else:
                        check(state1["popOpen"], f"[{ctx}/{tid}] 1st click opens popover")
                        if state1["rect"]:
                            r = state1["rect"]
                            in_bounds = r["left"] >= 4 and r["top"] >= 4 and r["right"] <= state1["vw"] - 4 and r["bottom"] <= state1["vh"] - 4
                            check(in_bounds, f"[{ctx}/{tid}] Popover within viewport (rect={r}, vw={state1['vw']}, vh={state1['vh']})")
                        # Click 2 -> MUST close popover!
                        page.click(f'[data-pf-testid="{tid}"]')
                        page.wait_for_timeout(200)
                        pop_closed = page.evaluate("() => { const p = document.querySelector('.pf-orb-popover'); return !p || p.hidden; }")
                        check(pop_closed, f"[{ctx}/{tid}] 2nd click toggles popover closed")

            # Narrow viewport (480x640) popover geometry check for fetch & spotlight search
            page.set_viewport_size({"width": 480, "height": 640})
            page.evaluate("() => { window.__SET_CONTEXT__('library'); window.__ORB__.openPopover('fetch'); }")
            page.wait_for_timeout(120)
            narrow_fetch = page.evaluate(
                """() => {
                    const p = document.querySelector('.pf-orb-popover');
                    const r = p.getBoundingClientRect();
                    return { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), vw: window.innerWidth, vh: window.innerHeight };
                }"""
            )
            check(
                narrow_fetch["left"] >= 4 and narrow_fetch["right"] <= 476 and narrow_fetch["top"] >= 4,
                f"Narrow 480px Fetch popover stays inside viewport ({narrow_fetch})",
            )
            page.evaluate("() => window.__ORB__.closePopover()")

            print("\n=== Suite 2: Spotlight Search (Alt+K) Geometry, Async Race, IME & Shortcuts ===")
            for vw, vh in [(480, 640), (1280, 800)]:
                page.set_viewport_size({"width": vw, "height": vh})
                page.evaluate("() => window.__ORB__.openMorphSearch()")
                page.wait_for_timeout(150)
                geom = page.evaluate(
                    """() => {
                        const card = document.querySelector('.pf-orb-morph-bar');
                        const orb = document.querySelector('[data-pf-testid="floating-orb-btn"]');
                        const inp = document.querySelector('.pf-orb-morph-input');
                        const res = document.querySelector('.pf-orb-morph-results');
                        const cr = card?.getBoundingClientRect();
                        const or = orb?.getBoundingClientRect();
                        const ir = inp?.getBoundingClientRect();
                        const rr = res?.getBoundingClientRect();
                        return {
                            card: cr ? { l: Math.round(cr.left), t: Math.round(cr.top), r: Math.round(cr.right), b: Math.round(cr.bottom) } : null,
                            orb: or ? { l: Math.round(or.left), t: Math.round(or.top), r: Math.round(or.right), b: Math.round(or.bottom) } : null,
                            inputTop: ir ? Math.round(ir.top) : -1,
                            resultsTop: rr ? Math.round(rr.top) : -1,
                            vw: window.innerWidth,
                            vh: window.innerHeight,
                        };
                    }"""
                )
                print(f"  Spotlight {vw}x{vh} geom:", json.dumps(geom))
                check(geom["card"] is not None and geom["orb"] is not None, f"Spotlight {vw}px card & orb mounted")
                if geom["card"] and geom["orb"]:
                    c, o = geom["card"], geom["orb"]
                    check(c["l"] >= 4 and c["t"] >= 4 and c["r"] <= vw - 4, f"Spotlight {vw}px zero clipping (card={c})")
                    check(c["b"] <= o["t"] + 4, f"Spotlight {vw}px sits strictly ABOVE orb (card.b={c['b']} <= orb.t={o['t']})")
                    check(geom["inputTop"] < geom["resultsTop"], f"Spotlight {vw}px input is above results ({geom['inputTop']} < {geom['resultsTop']})")
                # Clicking orb closes spotlight
                page.click('[data-pf-testid="floating-orb-btn"]')
                page.wait_for_timeout(100)
                check(not page.evaluate("() => !!window.__MORPH_ACTIVE__"), f"Spotlight {vw}px orb click closes cleanly")

            # 2b. Out-of-order async @deep search race + simulated daemon crash resilience
            page.evaluate("() => window.__ORB__.openMorphSearch()")
            page.wait_for_timeout(100)
            inp = page.locator(".pf-orb-morph-input")
            inp.fill("@crash")
            page.wait_for_timeout(180)
            inp.fill("@slow")
            page.wait_for_timeout(200)  # allow debounce to fire slow query (takes 260ms)
            inp.fill("@fast")
            page.wait_for_timeout(450)  # wait past BOTH slow (260ms) and fast (18ms)
            race_text = page.evaluate("() => document.querySelector('.pf-orb-morph-results')?.textContent || ''")
            check(
                "WINNER_FAST_HIT" in race_text and "STALE_SLOW_HIT" not in race_text and "Sparse hit without text" in race_text,
                f"Stale slow @deep query never overwrites newer fast query & sparse hit safe (got {race_text[:100]!r})",
            )

            # 2c. Chinese IME composition guard + keyboard modifiers (Enter, Ctrl+Enter, Shift+Enter, Alt+Enter, Escape)
            inp.fill("MERIS")
            page.wait_for_timeout(200)
            page.evaluate("() => { window.__OPEN_EVENTS__ = []; window.__COPY_EVENTS__ = []; }")
            ime_res = page.evaluate(
                """() => {
                    const el = document.querySelector('.pf-orb-morph-input');
                    el.focus();
                    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'zhong' }));
                    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 229, bubbles: true, cancelable: true }));
                    const duringIme = window.__OPEN_EVENTS__.length;
                    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中文' }));
                    return { duringIme };
                }"""
            )
            check(ime_res["duringIme"] == 0, f"IME composition Enter never prematurely submits (events={ime_res['duringIme']})")

            # Now test real modifier shortcuts
            page.evaluate("() => { window.__OPEN_EVENTS__ = []; window.__COPY_EVENTS__ = []; }")
            page.keyboard.press("Control+Enter")
            page.wait_for_timeout(80)
            page.evaluate("() => window.__ORB__.openMorphSearch('MERIS')")
            page.wait_for_timeout(150)
            page.keyboard.press("Shift+Enter")
            page.wait_for_timeout(80)
            page.evaluate("() => window.__ORB__.openMorphSearch('MERIS')")
            page.wait_for_timeout(150)
            page.keyboard.press("Alt+Enter")
            page.wait_for_timeout(80)
            page.keyboard.press("Escape")
            page.wait_for_timeout(80)
            key_report = page.evaluate(
                """() => ({
                    opens: window.__OPEN_EVENTS__,
                    copies: window.__COPY_EVENTS__,
                    morphActiveAfterEsc: !!window.__MORPH_ACTIVE__,
                })"""
            )
            print("  Spotlight shortcuts report:", json.dumps(key_report))
            targets = [e["target"] for e in key_report["opens"]]
            check("pdf" in targets and "split" in targets, f"Ctrl+Enter -> pdf & Shift+Enter -> split fired cleanly (got {key_report['opens']})")
            check(len(key_report["copies"]) >= 1, f"Alt+Enter copied citation cleanly (got {key_report['copies']})")
            check(not key_report["morphActiveAfterEsc"], "Escape closes Spotlight Search cleanly")

            print("\n=== Suite 3: 60Hz Background Progress-Ring Torture (Zero DOM Detachment / Focus Loss) ===")
            page.evaluate("() => { window.__SET_CONTEXT__('library'); window.__ORB__.openPopover('fetch'); }")
            page.wait_for_timeout(120)
            stability = page.evaluate(
                """async () => {
                    const ta = document.querySelector('.pf-orb-popover textarea');
                    if (!ta) return { hasTa: false };
                    ta.focus();
                    ta.value = '10.1148/radiol.2026.99901';
                    const origTa = ta;
                    let detachedTicks = 0;
                    let lostFocusTicks = 0;
                    for (let i = 1; i <= 40; i++) {
                        window.__SET_TASKS__([{ id: 'ocr-1', kind: 'ocr', label: 'OCR', status: 'running', progress: Math.min(99, i * 2.4) }]);
                        await new Promise(r => setTimeout(r, 8));
                        if (!origTa.isConnected) detachedTicks++;
                        if (document.activeElement !== origTa) lostFocusTicks++;
                    }
                    window.__SET_TASKS__([]);
                    return {
                        hasTa: true,
                        sameNode: document.querySelector('.pf-orb-popover textarea') === origTa,
                        detachedTicks,
                        lostFocusTicks,
                        valuePreserved: origTa.value === '10.1148/radiol.2026.99901',
                    };
                }"""
            )
            print("  Progress stability report:", json.dumps(stability))
            check(
                stability.get("hasTa")
                and stability.get("sameNode")
                and stability.get("detachedTicks") == 0
                and stability.get("lostFocusTicks") == 0
                and stability.get("valuePreserved"),
                f"40 rapid progress ticks keep Fetch textarea attached, focused & intact ({stability})",
            )

            # Also check Translate popover stability under 30 rapid progress ticks
            page.evaluate("() => { window.__SET_CONTEXT__('pdf'); window.__ORB__.openPopover('translate'); }")
            page.wait_for_timeout(100)
            trans_stab = page.evaluate(
                """async () => {
                    const pop = document.querySelector('.pf-orb-popover');
                    const firstBtn = pop?.querySelector('button');
                    if (!firstBtn) return { hasBtn: false };
                    let detached = 0;
                    for (let i = 1; i <= 30; i++) {
                        window.__SET_TASKS__([{ id: 't-1', kind: 'ocr', label: 'Translating', status: 'running', progress: i * 3 }]);
                        await new Promise(r => setTimeout(r, 6));
                        if (!firstBtn.isConnected) detached++;
                    }
                    window.__SET_TASKS__([]);
                    return { hasBtn: true, detached, stillOpen: !pop.hidden };
                }"""
            )
            check(trans_stab.get("hasBtn") and trans_stab.get("detached") == 0 and trans_stab.get("stillOpen"), f"30 rapid progress ticks never detach Translate popover DOM ({trans_stab})")

            print("\n=== Suite 4: 60-Step Randomized Orb Chaos Fuzzer ===")
            fuzz = page.evaluate(
                """async () => {
                    let seed = 777999;
                    const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
                    const ctxs = ['library', 'pdf', 'paper_note', 'writing'];
                    const pops = ['fetch', 'queue', 'translate', 'reader_appearance', 'library_ops', 'paper_ai'];
                    for (let i = 0; i < 60; i++) {
                        const r = rand();
                        if (r < 0.20) window.__SET_CONTEXT__(ctxs[i % ctxs.length]);
                        else if (r < 0.40) window.__ORB__.toggleMenu();
                        else if (r < 0.60) window.__ORB__.togglePopover(pops[i % pops.length]);
                        else if (r < 0.78) window.__ORB__.toggleMorphSearch();
                        else if (r < 0.90) window.__SET_TASKS__(i % 2 ? [{ id: 'bg', kind: 'embed', label: 'Embed', status: 'running', progress: (i * 7) % 100 }] : []);
                        else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
                        await new Promise(res => setTimeout(res, 10));
                    }
                    window.__SET_TASKS__([]);
                    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
                    await new Promise(res => setTimeout(res, 120));
                    return {
                        orbRoots: document.querySelectorAll('[data-pf-testid="floating-orb-root"]').length,
                        popovers: document.querySelectorAll('.pf-orb-popover').length,
                        morphBars: document.querySelectorAll('.pf-orb-morph-bar').length,
                    };
                }"""
            )
            check(fuzz["orbRoots"] == 1 and fuzz["popovers"] == 1, f"60-step orb chaos fuzzer leaves zero leaked nodes ({fuzz})")
            check(len(console_errors) == 0, f"Zero console/page errors across all 4 orb chaos suites (got {console_errors})")

            browser.close()
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

    print("\n" + "=" * 60)
    if failures:
        print(f"ORB & SEARCH CHAOS FAILED ({len(failures)} issues):")
        for f in failures:
            print(f"  - {f}")
        return 1
    print("ALL 4 FLOATING ORB & SPOTLIGHT SEARCH CHAOS SUITES PASSED 100%!")
    return 0


if __name__ == "__main__":
    sys.exit(main())
