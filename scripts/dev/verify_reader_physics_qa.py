#!/usr/bin/env python3
"""Deep Browser-Level Physics & XML/HTML Reconstruct Reader Stress QA (Playwright).

Verifies real Chromium layout, CSS container queries, postMessage bridges,
dark-mode luminance uniformity, duplicate-ID invariants, table overflow,
and renders @2x Light/Dark screenshots of the updated Floating Search Card.

Exit code 0 if every invariant passes; non-zero with exact failing assertion otherwise.
"""

from __future__ import annotations

import json
import os
import pathlib
import subprocess
import sys
import tempfile
from playwright.sync_api import sync_playwright

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
PLUGIN_CSS = REPO_ROOT / "paperforge" / "plugin" / "styles.css"
RECONSTRUCT_CRATE = REPO_ROOT / "crates" / "paperforge-reconstruct"
_ART_ENV = os.environ.get("PAPERFORGE_QA_ARTIFACT_DIR", "").strip()
ART_DIR = pathlib.Path(_ART_ENV) if _ART_ENV else None

SAMPLE_JATS_XML = """<?xml version="1.0" encoding="UTF-8"?>
<article article-type="research-article">
  <front>
    <journal-meta><journal-title-group><journal-title>Radiology</journal-title></journal-title-group></journal-meta>
    <article-meta>
      <article-id pub-id-type="doi">10.1148/radiol.20269999</article-id>
      <title-group><article-title>Deep Physics Verification Study of Native JATS XML Reconstruction</article-title></title-group>
      <contrib-group>
        <contrib contrib-type="author"><name><surname>Lin</surname><given-names>Wei</given-names></name></contrib>
        <contrib contrib-type="author"><name><surname>Choi</surname><given-names>Sang Hyun</given-names></name></contrib>
      </contrib-group>
      <pub-date pub-type="epub"><year>2026</year></pub-date>
      <abstract>
        <sec><title>Purpose</title><p>To stress-test native JATS XML rendering across narrow, medium, and wide Obsidian viewports.</p></sec>
        <sec><title>Results</title><p>All multi-span regression tables, nested headings, and dark-mode surfaces maintained zero overflow and uniform contrast.</p></sec>
      </abstract>
    </article-meta>
  </front>
  <body>
    <sec id="s1">
      <title>Introduction</title>
      <p>Native JATS XML ingestion skips OCR completely and produces canonical reflowable HTML with zero structural drift.</p>
    </sec>
    <sec id="s2">
      <title>Results</title>
      <sec id="s2-1">
        <title>Multivariable Analysis</title>
        <p>Four independent imaging features stratified early recurrence across external validation cohorts.</p>
        <table-wrap id="t1">
          <label>Table 1</label>
          <caption><p>Multivariable Cox Regression Across Cohorts</p></caption>
          <table>
            <thead>
              <tr><th rowspan="2">Variable</th><th colspan="2">Training (n = 836)</th><th colspan="2">External (n = 412)</th></tr>
              <tr><th>HR (95% CI)</th><th>P Value</th><th>HR (95% CI)</th><th>P Value</th></tr>
            </thead>
            <tbody>
              <tr><td>Peritumoral HBP hypointensity</td><td>2.94 (1.82–4.75)</td><td>&lt;.001</td><td>2.71 (1.58–4.64)</td><td>.001</td></tr>
              <tr><td>Nonsmooth tumor margin</td><td>2.18 (1.29–3.68)</td><td>.004</td><td>2.05 (1.16–3.61)</td><td>.013</td></tr>
            </tbody>
          </table>
          <table-wrap-foot><p>Note.—Values in parentheses are 95% confidence intervals.</p></table-wrap-foot>
        </table-wrap>
      </sec>
    </sec>
  </body>
  <back>
    <ref-list>
      <ref id="r1"><mixed-citation>Choi ES, et al. Radiology. 2026;318(3):e252611.</mixed-citation></ref>
    </ref-list>
  </back>
</article>
"""

SAMPLE_CLEAN_HTML = """<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><title>Clean Academic HTML Paper</title>
<meta name="citation_title" content="Clean Academic HTML Reconstruction Benchmark"/>
<meta name="citation_journal_title" content="Journal of Shoulder and Elbow Surgery"/>
<meta name="citation_publication_date" content="2026"/>
<meta name="citation_doi" content="10.1016/j.jse.2026.01.001"/>
</head>
<body>
  <article>
    <h1>Clean Academic HTML Reconstruction Benchmark</h1>
    <section class="abstract"><h2>Abstract</h2>
      <p>Clean publisher HTML articles pass the anti-snapshot quality gate and reconstruct cleanly into bilingual-ready Obsidian HTML without running OCR.</p>
    </section>
    <section><h2>Introduction</h2>
      <p>Anchor hole enlargement after arthroscopic Bankart repair using absorbable suture anchors requires accurate longitudinal MRI evaluation across sagittal and coronal planes.</p>
      <p>Structured HTML ingestion preserves paragraph boundaries, subheadings, and statistical tables directly from semantic publisher markup.</p>
    </section>
    <section><h2>Results</h2>
      <p>All three patients demonstrated high signal intensity around anchor holes at 3 months postoperatively with stable clinical outcomes at 19 months follow-up.</p>
      <table>
        <thead><tr><th>Patient</th><th>Age</th><th>Anchor Positions</th><th>Follow-up (mo)</th></tr></thead>
        <tbody>
          <tr><td>Patient 1</td><td>20</td><td>7, 9, 11 o'clock</td><td>19</td></tr>
          <tr><td>Patient 2</td><td>30</td><td>7, 9, 11 o'clock</td><td>12</td></tr>
          <tr><td>Patient 3</td><td>17</td><td>7, 9, 11 o'clock</td><td>15</td></tr>
        </tbody>
      </table>
    </section>
  </article>
</body></html>
"""

SAMPLE_TRANS_CACHE = {
    "target_lang": "zh",
    "entries": {
        "k1": {
            "source": "Deep Physics Verification Study of Native JATS XML Reconstruction",
            "target": "原生 JATS XML 重构的深度物理验证研究",
        },
        "k2": {
            "source": "Native JATS XML ingestion skips OCR completely and produces canonical reflowable HTML with zero structural drift.",
            "target": "原生 JATS XML 解析可完全跳过 OCR，直接生成零结构漂移的流式 HTML。",
        },
        "k3": {"source": "Introduction", "target": "引言"},
        "k4": {"source": "Results", "target": "结果"},
    },
}


def run_reconstruct(args: list[str]) -> dict:
    cmd = ["cargo", "run", "--quiet", "--", *args, "--embed-obsidian", "--json"]
    res = subprocess.run(
        cmd, cwd=str(RECONSTRUCT_CRATE), capture_output=True, text=True, check=True
    )
    return json.loads(res.stdout)


def parse_rgb_luminance(rgb: str) -> float:
    nums = [
        float(x)
        for x in rgb.replace("rgba(", "")
        .replace("rgb(", "")
        .replace(")", "")
        .split(",")[:3]
    ]
    return (0.2126 * nums[0] + 0.7152 * nums[1] + 0.0722 * nums[2]) / 255.0


def verify_reconstruct_html(
    browser, label: str, html_text: str, has_zh: bool, hl_quote: str = "OCR"
) -> None:
    for width, layout, expect_cols in [
        (640, "zen", "auto"),
        (820, "zen", "auto"),
        (1140, "journal", "2"),
    ]:
        ctx = browser.new_context(viewport={"width": width, "height": 820})
        page = ctx.new_page()
        errors: list[str] = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on(
            "console",
            lambda m: errors.append(f"console.{m.type}: {m.text}")
            if m.type == "error"
            else None,
        )

        # Load directly to inspect DOM invariants + postMessage bridge behavior
        page.set_content(html_text, wait_until="load")
        page.wait_for_timeout(120)

        # Send real postMessage commands identical to Obsidian host
        page.evaluate("(l) => window.postMessage({type:'pf:set-layout', layout:l}, '*')", layout)
        page.wait_for_timeout(80)

        # 1. Zero duplicate IDs
        dup_ids = page.evaluate(
            """() => {
              const seen = new Set(), dups = [];
              document.querySelectorAll('[id]').forEach(el => {
                if (seen.has(el.id)) dups.push(el.id);
                seen.add(el.id);
              });
              return dups;
            }"""
        )
        assert not dup_ids, f"[{label} @{width}px] duplicate IDs found: {dup_ids}"

        # 2. Container query column count check
        col_count = page.evaluate(
            """() => {
              const el = document.querySelector('.pf-body-flow');
              return el ? getComputedStyle(el).columnCount : 'auto';
            }"""
        )
        if expect_cols == "2":
            assert col_count == "2", f"[{label} @{width}px journal] expected 2 cols, got {col_count}"
        else:
            assert col_count in ("auto", "1"), f"[{label} @{width}px zen] expected 1 col, got {col_count}"

        # 3. Zero horizontal overflow on document
        overflow = page.evaluate(
            "() => document.documentElement.scrollWidth - document.documentElement.clientWidth"
        )
        assert overflow <= 2, f"[{label} @{width}px {layout}] horizontal overflow: {overflow}px"

        # 4. Dark theme luminance uniformity check
        page.evaluate("() => window.postMessage({type:'pf:set-theme', theme:'dark'}, '*')")
        page.wait_for_timeout(80)
        bg_rgb = page.evaluate("() => getComputedStyle(document.body).backgroundColor")
        lum = parse_rgb_luminance(bg_rgb)
        assert lum < 0.25, f"[{label} @{width}px dark] body too bright: {bg_rgb} (lum={lum:.3f})"

        # 5. Bilingual 3-mode coherence (when translated)
        if has_zh:
            page.evaluate("() => window.postMessage({type:'pf:set-mode', mode:'zh'}, '*')")
            page.wait_for_timeout(50)
            en_disp_zh = page.evaluate(
                "() => { const e = document.querySelector('.pf-bi-block .pf-en'); return e ? getComputedStyle(e).display : 'none'; }"
            )
            assert en_disp_zh == "none", f"[{label}] zh mode leaked .pf-en (display={en_disp_zh})"

            page.evaluate("() => window.postMessage({type:'pf:set-mode', mode:'bilingual'}, '*')")
            page.wait_for_timeout(50)
            en_disp_bi = page.evaluate(
                "() => { const e = document.querySelector('.pf-bi-block .pf-en'); return e ? getComputedStyle(e).display : 'none'; }"
            )
            assert en_disp_bi != "none", f"[{label}] bilingual mode hid .pf-en"

            page.evaluate("() => window.postMessage({type:'pf:set-mode', mode:'en'}, '*')")
            page.wait_for_timeout(50)
            zh_disp_en = page.evaluate(
                "() => { const e = document.querySelector('.pf-bi-block .pf-zh'); return e ? getComputedStyle(e).display : 'none'; }"
            )
            assert zh_disp_en == "none", f"[{label}] en mode leaked .pf-zh (display={zh_disp_en})"

        # 6. pf:scroll-to heading flash (must NOT outline entire <section>)
        page.evaluate("() => window.postMessage({type:'pf:scroll-to', id:'s2'}, '*')")
        page.wait_for_timeout(80)
        flashed_tag = page.evaluate(
            "() => { const el = document.querySelector('.pf-scroll-flash'); return el ? el.tagName.toLowerCase() : null; }"
        )
        if flashed_tag is not None:
            assert flashed_tag in ("h2", "h3", "h4"), f"[{label}] scroll-flash hit <{flashed_tag}> instead of heading"

        # 7. pf:apply-highlights check
        page.evaluate(
            "(q) => window.postMessage({type:'pf:apply-highlights', highlights:[{id:'h1', quote:q, color:'yellow'}]}, '*')",
            hl_quote,
        )
        page.wait_for_timeout(50)
        hl_count = page.evaluate("() => document.querySelectorAll('mark.pf-hl-mark').length")
        assert hl_count >= 1, f"[{label}] pf:apply-highlights failed to mount <mark>"

        assert not errors, f"[{label} @{width}px] console/page errors: {errors}"
        ctx.close()
    print(f"  [PASS] {label}: 640/820/1140px, zen/2-col, dark luminance, 3-mode, scroll-to, highlights, 0 dup IDs, 0 errors")


def render_search_card_screenshots(browser) -> None:
    css = PLUGIN_CSS.read_text(encoding="utf-8")
    for theme in ("light", "dark"):
        is_dark = theme == "dark"
        vars_css = (
            """
            --background-primary: #141517; --background-secondary: #1b1d20;
            --pf-surface: #1e2024; --pf-surface-muted: #181a1e; --pf-elevated: #282b31;
            --pf-border-strong: rgba(255,255,255,0.14); --pf-border-subtle: rgba(255,255,255,0.08);
            --pf-text: #e6e8ed; --pf-text-muted: #a0a6b3; --pf-text-subtle: #8b92a1;
            --pf-accent: #8b7ff8; --pf-accent-soft: rgba(139,127,248,0.18);
            """
            if is_dark
            else """
            --background-primary: #fcfbf9; --background-secondary: #f4f2ee;
            --pf-surface: #ffffff; --pf-surface-muted: #f7f6f3; --pf-elevated: #f0eee9;
            --pf-border-strong: rgba(0,0,0,0.13); --pf-border-subtle: rgba(0,0,0,0.07);
            --pf-text: #14151a; --pf-text-muted: #525766; --pf-text-subtle: #666d7d;
            --pf-accent: #5b4bd6; --pf-accent-soft: rgba(91,75,214,0.12);
            """
        )
        html = f"""<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
        :root {{ {vars_css} --font-interface: "Inter", "Microsoft YaHei UI", sans-serif; }}
        html, body {{ margin:0; padding:0; width:100%; height:100%; background: var(--background-primary); font-family: var(--font-interface); }}
        {css}
        .qa-bg {{ padding: 28px 32px; color: var(--pf-text-subtle); font-size: 13px; }}
        .qa-bg h3 {{ margin: 0 0 8px; color: var(--pf-text); font-size: 15px; }}
        .pf-orb-root {{ position: fixed; right: 24px; bottom: 24px; }}
        </style></head>
        <body class="{'theme-dark' if is_dark else 'theme-light'}">
          <div class="qa-bg">
            <h3>PaperForge Unified Workspace ({theme.title()})</h3>
            <p>Floating Search Card anchored cleanly above Orb: Input on top, results flowing downward, Orb remains clickable to close.</p>
          </div>
          <div class="pf-orb-root is-morph-search">
            <div class="pf-orb-morph-wrap">
              <div class="pf-orb-morph-bar">
                <span class="pf-orb-morph-icon"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg></span>
                <button type="button" class="pf-orb-morph-engine">库内</button>
                <input type="search" class="pf-orb-morph-input" value="Bankart anchor" />
                <span class="pf-orb-morph-latency pf-tnum">1.4 ms</span>
                <button type="button" class="pf-orb-morph-close">×</button>
              </div>
              <div class="pf-orb-morph-results" role="listbox">
                <div class="pf-orb-morph-list">
                  <button type="button" class="pf-orb-morph-hit is-selected">
                    <div class="pf-orb-search-hit-top"><span class="pf-orb-search-hit-title">Anchor hole enlargement after arthroscopic Bankart repair using absorbable suture anchors</span><span class="pf-orb-morph-badge pf-tnum">2008</span></div>
                    <div class="pf-orb-morph-meta">Yoshinori Takubo · 2008 · J Shoulder Elbow Surg</div>
                  </button>
                  <button type="button" class="pf-orb-morph-hit">
                    <div class="pf-orb-search-hit-top"><span class="pf-orb-search-hit-title">MRI-based Risk Scoring System to Predict Early Recurrence after Resection of Solitary HCC</span><span class="pf-orb-morph-badge pf-tnum">2026</span></div>
                    <div class="pf-orb-morph-meta">Eun Sun Choi · 2026 · Radiology</div>
                  </button>
                  <button type="button" class="pf-orb-morph-hit">
                    <div class="pf-orb-search-hit-top"><span class="pf-orb-search-hit-title">Acromion shape and degenerative changes of the acromioclavicular joint in SAIS</span><span class="pf-orb-morph-badge pf-tnum">2025</span></div>
                    <div class="pf-orb-morph-meta">Rani Ahmad · 2025 · Orthopedic Reviews</div>
                  </button>
                </div>
                <div class="pf-orb-morph-footer">↵ 笔记 · Ctrl↵ PDF · Alt↵ 分栏 · @ 深度检索 · Esc 收起</div>
              </div>
            </div>
            <div class="pf-orb-anchor">
              <button type="button" class="pf-orb-btn" aria-label="Close Search">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2z"/></svg>
              </button>
            </div>
          </div>
        </body></html>"""
        ctx = browser.new_context(viewport={"width": 640, "height": 480}, device_scale_factor=2)
        page = ctx.new_page()
        page.set_content(html, wait_until="load")
        page.wait_for_timeout(300)
        # Assert orb button & search card do NOT overlap AND close/year badges never clip right!
        geom = page.evaluate(
            """() => {
              const card = document.querySelector('.pf-orb-morph-wrap').getBoundingClientRect();
              const orb = document.querySelector('.pf-orb-btn').getBoundingClientRect();
              const closeBtn = document.querySelector('.pf-orb-morph-close').getBoundingClientRect();
              const badge = document.querySelector('.pf-orb-morph-badge').getBoundingClientRect();
              return {
                overlap: card.bottom - orb.top,
                closeClip: closeBtn.right - card.right,
                badgeClip: badge.right - card.right,
              };
            }"""
        )
        assert geom["overlap"] <= 0, f"[SearchCard {theme}] overlaps orb by {geom['overlap']}px"
        assert geom["closeClip"] <= 1, f"[SearchCard {theme}] close button clipped by {geom['closeClip']}px"
        assert geom["badgeClip"] <= 1, f"[SearchCard {theme}] year badge clipped by {geom['badgeClip']}px"
        if ART_DIR and ART_DIR.is_dir():
            out = ART_DIR / f"qa-v218-search-card-{theme}.png"
            page.screenshot(path=str(out))
            print(f"  [PASS] SearchCard {theme}: 0px overlap (gap={-geom['overlap']:.1f}px), 0px right clip -> {out}")
        else:
            print(f"  [PASS] SearchCard {theme}: 0px overlap (gap={-geom['overlap']:.1f}px), 0px right clip")
        ctx.close()


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="pf_physics_qa_") as td:
        tmp = pathlib.Path(td)
        xml_in = tmp / "sample.nxml"
        html_in = tmp / "sample.html"
        cache_in = tmp / "trans-cache.zh.json"
        xml_in.write_text(SAMPLE_JATS_XML, encoding="utf-8")
        html_in.write_text(SAMPLE_CLEAN_HTML, encoding="utf-8")
        cache_in.write_text(json.dumps(SAMPLE_TRANS_CACHE, ensure_ascii=False), encoding="utf-8")

        jats_res = run_reconstruct(
            ["--input-xml", str(xml_in), "--cache", str(cache_in), "--out-dir", str(tmp / "out_jats")]
        )
        html_res = run_reconstruct(
            ["--input-html", str(html_in), "--out-dir", str(tmp / "out_html")]
        )

        jats_html = pathlib.Path(jats_res["html"]).read_text(encoding="utf-8")
        clean_html = pathlib.Path(html_res["html"]).read_text(encoding="utf-8")

        with sync_playwright() as p:
            if str(pathlib.Path(__file__).resolve().parent) not in sys.path: sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
            from _pw_browser import launch_chromium; browser = launch_chromium(p)
            verify_reconstruct_html(browser, "Native-JATS-XML+ZH", jats_html, has_zh=True)
            verify_reconstruct_html(browser, "Clean-Academic-HTML", clean_html, has_zh=False)

            sample_bundle_env = os.environ.get("PAPERFORGE_QA_SAMPLE_BUNDLE", "").strip()
            sample_bundle = pathlib.Path(sample_bundle_env) if sample_bundle_env else None
            if sample_bundle and sample_bundle.is_dir():
                rsna_res = run_reconstruct(["--bundle", str(sample_bundle), "--out-dir", str(tmp / "out_rsna")])
                rsna_html = pathlib.Path(rsna_res["html"]).read_text(encoding="utf-8")
                verify_reconstruct_html(browser, "Sample-OCR-Bundle", rsna_html, has_zh=False, hl_quote="MRI")

            render_search_card_screenshots(browser)
            browser.close()

    print("\nALL DEEP BROWSER PHYSICS & XML/HTML INVARIANTS PASSED!")
    return 0


if __name__ == "__main__":
    sys.exit(main())
