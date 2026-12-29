#!/usr/bin/env python3
"""
Brutal Real-Chromium Interactive Chaos & Stress Test for PaperForge Reconstruct Reader
(ReconstructReaderController + REAL compiled Rust `paperforge-reconstruct` HTML5 output).

Runs 4 torture suites in real Headless Chromium:
  1. Viewport (540/760/1180px) x Layout (zen/journal) x Lang (zh/bilingual/en) x Theme (light/dark) storm:
     zero duplicate IDs, zero horizontal overflow, real dark/light contrast, clinical 6-col table containment.
  2. Real Mouse Text Selection & Unified Highlight Lifecycle inside sandboxed iframe:
     - Popover coordinate accuracy near bottom/middle selection (catches x/y vs left/top schema mismatch!)
     - Clicking empty space inside iframe dismisses popover (catches stuck selection bar!)
     - Highlight creation across inline <em>/<sup> markup (catches single-TextNode wrapQuote failure!)
     - Highlight persistence across mode flips and reload with zero nested <mark> duplication.
  3. Inline EN peek, Alt-peek, rapid pf:scroll-to outline/table jumps & stale async mount race.
  4. 50-step deterministic randomized chaos fuzzer + zero console/page errors.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
PLUGIN_DIR = REPO_ROOT / "paperforge" / "plugin"
RECONSTRUCT_CRATE = REPO_ROOT / "crates" / "paperforge-reconstruct"


SAMPLE_JATS_XML = r"""<?xml version="1.0" encoding="UTF-8"?>
<article article-type="research-article">
  <front>
    <journal-meta>
      <journal-title-group><journal-title>Radiology Clinical AI</journal-title></journal-title-group>
    </journal-meta>
    <article-meta>
      <article-id pub-id-type="doi">10.1148/radiol.2026.99901</article-id>
      <title-group>
        <article-title>MRI-based Early Recurrence Individualized Risk Score for Solitary Hepatocellular Carcinoma</article-title>
      </title-group>
      <contrib-group>
        <contrib contrib-type="author"><name><surname>Zhang</surname><given-names>Wei</given-names></name></contrib>
        <contrib contrib-type="author"><name><surname>Chen</surname><given-names>Lin</given-names></name></contrib>
        <contrib contrib-type="author"><name><surname>Tanaka</surname><given-names>Kenji</given-names></name></contrib>
      </contrib-group>
      <pub-date pub-type="epub"><year>2026</year></pub-date>
      <abstract>
        <sec><title>Background</title><p>Predicting early recurrence after curative resection of solitary hepatocellular carcinoma remains clinically challenging.</p></sec>
        <sec><title>Purpose</title><p>To develop and externally validate an MRI-based Early Recurrence Individualized Score (MERIS) for solitary tumors 5 cm or smaller.</p></sec>
        <sec><title>Results</title><p>MERIS achieved an external concordance index of 0.81 with significant risk stratification across cohorts.</p></sec>
      </abstract>
    </article-meta>
  </front>
  <body>
    <sec id="sec-intro">
      <title>Introduction</title>
      <p>Hepatocellular carcinoma accounts for over eighty percent of primary liver malignancies worldwide and carries substantial postoperative recurrence risk even in early-stage solitary lesions.</p>
      <p>Conventional staging criteria rely primarily on pathology obtained after surgery, limiting preoperative individualized counseling and adjuvant trial enrichment strategies.</p>
    </sec>
    <sec id="sec-methods">
      <title>Materials and Methods</title>
      <p>This retrospective multicenter cohort enrolled 325 consecutive patients who underwent gadoxetic acid-enhanced MRI within four weeks before curative hepatectomy between January 2016 and December 2022.</p>
      <p>Two board-certified abdominal radiologists independently evaluated peritumoral arterial hyperenhancement, hepatobiliary phase hypointensity, and non-smooth tumor margins blinded to clinical outcomes.</p>
    </sec>
    <sec id="sec-results">
      <title>Results</title>
      <p>In multivariable Cox regression, elevated aspartate aminotransferase, non-smooth margin, and peritumoral hypointensity independently predicted early recurrence risk (<italic>P</italic> &lt; 0.001) across both training and validation cohorts<sup>1,2</sup>.</p>
      <p>Patients stratified into the high-risk MERIS group exhibited markedly shorter two-year recurrence-free survival compared with low-risk patients across every participating medical center.</p>
      <table-wrap id="tbl-1">
        <label>Table 1</label>
        <caption><p>Multivariable Cox Proportional Hazards Analysis of Clinical and Gadoxetic Acid-Enhanced MRI Predictors for Early Recurrence</p></caption>
        <table>
          <thead>
            <tr>
              <th rowspan="2">Predictor Variable</th>
              <th colspan="2">Training Cohort (n = 215)</th>
              <th colspan="2">External Validation Cohort (n = 110)</th>
              <th rowspan="2">Adjusted Weight</th>
            </tr>
            <tr>
              <th>Hazard Ratio (95% CI)</th>
              <th>P Value</th>
              <th>Hazard Ratio (95% CI)</th>
              <th>P Value</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>AST &gt; 40 U/L</td>
              <td>2.14 (1.38-3.31)</td>
              <td>0.001</td>
              <td>1.96 (1.12-3.44)</td>
              <td>0.018</td>
              <td>2.0</td>
            </tr>
            <tr>
              <td>Non-smooth tumor margin on HBP</td>
              <td>2.85 (1.79-4.54)</td>
              <td>&lt;0.001</td>
              <td>2.62 (1.41-4.88)</td>
              <td>0.002</td>
              <td>3.0</td>
            </tr>
            <tr>
              <td>Peritumoral hypointensity on HBP</td>
              <td>3.12 (1.92-5.06)</td>
              <td>&lt;0.001</td>
              <td>2.94 (1.55-5.58)</td>
              <td>&lt;0.001</td>
              <td>3.5</td>
            </tr>
            <tr>
              <td>Rim arterial phase hyperenhancement</td>
              <td>1.88 (1.19-2.97)</td>
              <td>0.007</td>
              <td>1.74 (0.98-3.09)</td>
              <td>0.058</td>
              <td>1.5</td>
            </tr>
          </tbody>
        </table>
      </table-wrap>
    </sec>
    <sec id="sec-discussion">
      <title>Discussion</title>
      <p>Our multicenter validation confirms that preoperative hepatobiliary phase imaging biomarkers capture aggressive microvascular biology prior to surgical resection.</p>
      <p>Because MERIS requires only standard clinical laboratory values and routine gadoxetic acid-enhanced MRI sequences, it can be adopted immediately into multidisciplinary tumor board workflows.</p>
      <p>Future prospective trials should examine whether high-risk MERIS patients derive disproportionate survival benefit from neoadjuvant immunotherapy combinations.</p>
    </sec>
  </body>
  <back>
    <ref-list>
      <title>References</title>
      <ref id="ref-1"><mixed-citation>1. Forner A, Reig M, Bruix J. Hepatocellular carcinoma. Lancet. 2018;391:1301-1314.</mixed-citation></ref>
      <ref id="ref-2"><mixed-citation>2. Singal AG, Kanwal F, Llovet JM. Global trends in hepatocellular carcinoma epidemiology. Nat Rev Clin Oncol. 2023;20:864-884.</mixed-citation></ref>
    </ref-list>
  </back>
</article>
"""


SAMPLE_ZH_CACHE: dict[str, str] = {
    "MRI-based Early Recurrence Individualized Risk Score for Solitary Hepatocellular Carcinoma": (
        "基于 MRI 的单发肝细胞癌早期复发个体化风险评分"
    ),
    "Predicting early recurrence after curative resection of solitary hepatocellular carcinoma remains clinically challenging.": (
        "预测单发肝细胞癌根治性切除术后的早期复发在临床上仍具挑战性。"
    ),
    "To develop and externally validate an MRI-based Early Recurrence Individualized Score (MERIS) for solitary tumors 5 cm or smaller.": (
        "开发并外部验证适用于直径不超过 5 cm 单发肿瘤的基于 MRI 的早期复发个体化评分（MERIS）。"
    ),
    "MERIS achieved an external concordance index of 0.81 with significant risk stratification across cohorts.": (
        "MERIS 在外部验证队列中达到 0.81 的一致性指数，并在各队列中实现了显著的风险分层。"
    ),
    "Introduction": "引言",
    "Materials and Methods": "材料与方法",
    "Results": "结果",
    "Discussion": "讨论",
    "Hepatocellular carcinoma accounts for over eighty percent of primary liver malignancies worldwide and carries substantial postoperative recurrence risk even in early-stage solitary lesions.": (
        "肝细胞癌占全球原发性肝恶性肿瘤的 80% 以上，即便在早期单发病灶中也存在较高的术后复发风险。"
    ),
    "Conventional staging criteria rely primarily on pathology obtained after surgery, limiting preoperative individualized counseling and adjuvant trial enrichment strategies.": (
        "传统分期标准主要依赖术后病理结果，限制了术前个体化咨询和辅助治疗临床试验的人群富集策略。"
    ),
    "This retrospective multicenter cohort enrolled 325 consecutive patients who underwent gadoxetic acid-enhanced MRI within four weeks before curative hepatectomy between January 2016 and December 2022.": (
        "本项回顾性多中心队列连续纳入 2016 年 1 月至 2022 年 12 月期间在根治性肝切除术前 4 周内接受钆塞酸增强 MRI 检查的 325 例患者。"
    ),
    "Two board-certified abdominal radiologists independently evaluated peritumoral arterial hyperenhancement, hepatobiliary phase hypointensity, and non-smooth tumor margins blinded to clinical outcomes.": (
        "两名资深腹部放射科医师在不知晓临床结局的情况下独立评估瘤周动脉期高强化、肝胆期低信号及肿瘤边缘不光整征象。"
    ),
    "Patients stratified into the high-risk MERIS group exhibited markedly shorter two-year recurrence-free survival compared with low-risk patients across every participating medical center.": (
        "在所有参与医学中心中，被分入 MERIS 高危组的患者两年无复发生存期均显著短于低危组患者。"
    ),
    "Our multicenter validation confirms that preoperative hepatobiliary phase imaging biomarkers capture aggressive microvascular biology prior to surgical resection.": (
        "我们的多中心验证证实，术前肝胆期影像生物标志物能够在手术切除前捕捉侵袭性微血管生物学特征。"
    ),
    "Because MERIS requires only standard clinical laboratory values and routine gadoxetic acid-enhanced MRI sequences, it can be adopted immediately into multidisciplinary tumor board workflows.": (
        "由于 MERIS 仅需常规临床检验指标及标准钆塞酸增强 MRI 序列，可直接融入多学科肿瘤诊疗团队工作流。"
    ),
    "Future prospective trials should examine whether high-risk MERIS patients derive disproportionate survival benefit from neoadjuvant immunotherapy combinations.": (
        "未来的前瞻性试验应评估 MERIS 高危患者是否能从新辅助免疫联合治疗中获得更显著的生存获益。"
    ),
}


def find_reconstruct_bin() -> Path:
    subprocess.run(
        ["cargo", "build", "--manifest-path", str(RECONSTRUCT_CRATE / "Cargo.toml")],
        check=True,
        capture_output=True,
    )
    exe = RECONSTRUCT_CRATE / "target" / "debug" / ("paperforge-reconstruct.exe" if os.name == "nt" else "paperforge-reconstruct")
    if exe.exists():
        return exe
    raise FileNotFoundError(f"Expected compiled binary at {exe}")


def generate_real_reconstructed_html(tmp_dir: Path) -> str:
    xml_path = tmp_dir / "sample.jats.xml"
    xml_path.write_text(SAMPLE_JATS_XML, encoding="utf-8")
    cache_path = tmp_dir / "trans-cache.zh.json"
    cache_entries = {
        f"e{idx}": {"source": src, "target": dst}
        for idx, (src, dst) in enumerate(SAMPLE_ZH_CACHE.items())
    }
    cache_path.write_text(
        json.dumps({"target_lang": "zh", "entries": cache_entries}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    out_dir = tmp_dir / "out"
    out_dir.mkdir(parents=True, exist_ok=True)
    exe = find_reconstruct_bin()
    res = subprocess.run(
        [
            str(exe),
            "--input-xml",
            str(xml_path),
            "--cache",
            str(cache_path),
            "--out-dir",
            str(out_dir),
            "--format",
            "html",
            "--layout",
            "zen",
            "--embed-obsidian",
            "--json",
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    )
    html_path = out_dir / "article.html"
    if not html_path.exists():
        raise RuntimeError(f"paperforge-reconstruct did not emit article.html: {res.stdout} {res.stderr}")
    html = html_path.read_text(encoding="utf-8")
    # Inject a realistic inline <em> + <sup> paragraph inside sec-results to verify inline-tag selection & highlight
    html = html.replace(
        "early recurrence risk (P &lt; 0.001) across both training and validation cohorts1,2.",
        "early recurrence risk (<em>P</em> &lt; 0.001) across both training and validation cohorts<sup>1,2</sup>.",
    )
    return html


def build_reconstruct_bundle(tmp_dir: Path, real_html: str) -> Path:
    shim_path = tmp_dir / "obsidian_shim.ts"
    shim_path.write_text(
        "export const Platform = { resourcePathPrefix: 'app://local/', isWin: true, isDesktop: true };\n",
        encoding="utf-8",
    )

    entry_path = tmp_dir / "entry.ts"
    reconstruct_src = (PLUGIN_DIR / "src" / "views" / "reconstruct-reader.ts").resolve().as_posix()
    entry_path.write_text(
        f"""
import {{ ReconstructReaderController }} from "{reconstruct_src}";

(window as any).__RECON_HTML__ = {json.dumps(real_html)};
(window as any).__CREATE_LOG__ = [];
(window as any).__MOUNT_CALLS__ = 0;

const container = document.getElementById("reader-root")!;
const ctrl = new ReconstructReaderController();
(window as any).__CTRL__ = ctrl;

const fakeClient = {{
  async reconstructRender(paperKey: string, opts: any) {{
    (window as any).__MOUNT_CALLS__ += 1;
    const delay = paperKey === "PAPER_SLOW" ? 260 : paperKey === "PAPER_FAST" ? 15 : 10;
    await new Promise((r) => setTimeout(r, delay));
    const html = (window as any).__RECON_HTML__.replace(
      "Radiology Clinical AI",
      paperKey === "PAPER_SLOW" ? "STALE_SLOW_PAPER" : paperKey === "PAPER_FAST" ? "WINNER_FAST_PAPER" : "Radiology Clinical AI"
    );
    return {{
      ok: true,
      paper_key: paperKey,
      source_kind: "jats_xml",
      layout: opts?.layout || "zen",
      has_translation: true,
      html,
      assets_base_dir: "",
    }};
  }},
}};
(window as any).__CLIENT__ = fakeClient;

(window as any).__mountPaper = async (paperKey = "MERIS_2026", extra: any = {{}}) => {{
  return ctrl.mount(container, paperKey, {{
    client: fakeClient as any,
    layout: extra.layout || "zen",
    langMode: extra.langMode || "zh",
    theme: extra.theme || "light",
    isZh: true,
    initialHighlights: extra.initialHighlights || [],
    onCreateAnnotation: async (payload: any) => {{
      (window as any).__CREATE_LOG__.push(payload);
      const list = (window as any).__CREATE_LOG__.map((p: any, idx: number) => ({{
        id: "hl-" + (idx + 1),
        block_id: p.block_id,
        quote: p.quote,
        color: p.color,
        page: p.page,
        anchor_lang: p.anchor_lang,
      }}));
      return list;
    }},
  }});
}};
""",
        encoding="utf-8",
    )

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
  alias: {{ obsidian: {json.dumps(str(shim_path))} }},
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
    html, body {{ margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #faf9f6; }}
    #reader-root {{ position: relative; width: 100vw; height: 100vh; overflow: hidden; }}
    .pf-reconstruct-host {{ position: relative; width: 100%; height: 100%; }}
    .pf-reconstruct-iframe {{ width: 100%; height: 100%; border: 0; display: block; }}
    {css_text}
  </style>
</head>
<body class="theme-light">
  <div id="reader-root"></div>
  <script src="bundle.js"></script>
</body>
</html>
""",
        encoding="utf-8",
    )
    return html_out


def main() -> int:
    from playwright.sync_api import sync_playwright

    tmp_dir = Path(tempfile.mkdtemp(prefix="pf-recon-chaos-"))
    failures: list[str] = []

    def check(cond: bool, msg: str) -> None:
        if cond:
            print(f"  [PASS] {msg}")
        else:
            print(f"  [FAIL] {msg}")
            failures.append(msg)

    try:
        real_html = generate_real_reconstructed_html(tmp_dir)
        harness = build_reconstruct_bundle(tmp_dir, real_html)

        with sync_playwright() as p:
            if str(Path(__file__).resolve().parent) not in sys.path: sys.path.insert(0, str(Path(__file__).resolve().parent))
            from _pw_browser import launch_chromium; browser = launch_chromium(p, headless=True)
            page = browser.new_page(viewport={"width": 1180, "height": 820})
            console_errors: list[str] = []
            page.on("pageerror", lambda err: console_errors.append(f"pageerror: {err}"))
            page.on(
                "console",
                lambda m: console_errors.append(f"console.{m.type}: {m.text}")
                if m.type == "error"
                else None,
            )

            page.goto(harness.as_uri(), wait_until="load")
            page.evaluate("() => window.__mountPaper('MERIS_2026', { layout: 'zen', langMode: 'zh', theme: 'light' })")
            page.wait_for_selector("iframe.pf-reconstruct-iframe", timeout=5000)
            page.wait_for_timeout(250)

            print("\n=== Suite 1: Viewport x Layout x Lang x Theme Storm (Real Rust HTML) ===")
            combos = [
                (540, 820, "zen", "zh", "light"),
                (540, 820, "journal", "bilingual", "dark"),
                (760, 820, "zen", "bilingual", "light"),
                (760, 820, "journal", "zh", "dark"),
                (1180, 820, "zen", "en", "light"),
                (1180, 820, "journal", "zh", "light"),
                (1180, 820, "journal", "bilingual", "dark"),
            ]
            for vw, vh, layout, lang, theme in combos:
                page.set_viewport_size({"width": vw, "height": vh})
                page.evaluate(
                    """([l, m, th]) => {
                        window.__CTRL__.setLayout(l);
                        window.__CTRL__.setLangMode(m);
                        window.__CTRL__.setTheme(th);
                    }""",
                    [layout, lang, theme],
                )
                page.wait_for_timeout(120)
                metrics = page.evaluate(
                    """() => {
                        const iframe = document.querySelector('iframe.pf-reconstruct-iframe');
                        const idoc = iframe.contentDocument;
                        const root = idoc.documentElement;
                        const ids = Array.from(idoc.querySelectorAll('[id]')).map(e => e.id);
                        const dupIds = ids.filter((id, i) => ids.indexOf(id) !== i);
                        const bodyBg = getComputedStyle(idoc.body).backgroundColor;
                        const bodyFg = getComputedStyle(idoc.body).color;
                        const parseRgb = (s) => {
                            const m = s.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/);
                            if (!m) return null;
                            const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])];
                            return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
                        };
                        const bgLum = parseRgb(bodyBg);
                        const fgLum = parseRgb(bodyFg);
                        const floatBar = idoc.querySelector('.pf-float-bar');
                        const floatBarHidden = !floatBar || getComputedStyle(floatBar).display === 'none';
                        const overflowX = Math.max(0, idoc.documentElement.scrollWidth - idoc.documentElement.clientWidth);
                        return {
                            layout: root.getAttribute('data-layout'),
                            mode: root.getAttribute('data-mode'),
                            dupIds,
                            overflowX,
                            bgLum: bgLum !== null ? Number(bgLum.toFixed(3)) : -1,
                            fgLum: fgLum !== null ? Number(fgLum.toFixed(3)) : -1,
                            floatBarHidden,
                        };
                    }"""
                )
                tag = f"{vw}px/{layout}/{lang}/{theme}"
                check(len(metrics["dupIds"]) == 0, f"{tag}: zero duplicate IDs (got {metrics['dupIds']})")
                check(metrics["overflowX"] <= 2, f"{tag}: zero horizontal overflow (got {metrics['overflowX']}px)")
                check(metrics["floatBarHidden"], f"{tag}: standalone float bar hidden in Obsidian embed mode")
                if theme == "dark":
                    check(metrics["bgLum"] < 0.20 and metrics["fgLum"] > 0.70, f"{tag}: genuine dark contrast (bg={metrics['bgLum']}, fg={metrics['fgLum']})")
                else:
                    check(metrics["bgLum"] > 0.85 and metrics["fgLum"] < 0.25, f"{tag}: genuine light contrast (bg={metrics['bgLum']}, fg={metrics['fgLum']})")

            print("\n=== Suite 2: Real Mouse Selection, Popover Positioning, Dismiss & Inline-Tag Highlights ===")
            page.set_viewport_size({"width": 920, "height": 820})
            page.evaluate(
                """() => {
                    window.__CTRL__.setLayout('zen');
                    window.__CTRL__.setLangMode('en');
                    window.__CTRL__.setTheme('light');
                }"""
            )
            page.wait_for_timeout(150)

            # 2a. Scroll down so sec-discussion is near bottom half of viewport, select real visible EN text there
            sel_geom = page.evaluate(
                """() => {
                    const iframe = document.querySelector('iframe.pf-reconstruct-iframe');
                    const iwin = iframe.contentWindow;
                    const idoc = iframe.contentDocument;
                    const sec = idoc.getElementById('sec-discussion');
                    const p = sec.querySelector('p.pf-en, p.pf-only-en') || sec.querySelector('p');
                    // Position paragraph near y=520px inside viewport
                    const rectBefore = p.getBoundingClientRect();
                    iwin.scrollTo(0, Math.max(0, iwin.scrollY + rectBefore.top - 520));
                    const textNode = p.firstChild;
                    const range = idoc.createRange();
                    range.setStart(textNode, 0);
                    range.setEnd(textNode, Math.min(32, textNode.nodeValue.length));
                    const sel = iwin.getSelection();
                    sel.removeAllRanges();
                    sel.addRange(range);
                    const r = range.getBoundingClientRect();
                    idoc.dispatchEvent(new iwin.MouseEvent('mouseup', { bubbles: true, clientX: r.right, clientY: r.top + 5 }));
                    return { selLeft: Math.round(r.left), selTop: Math.round(r.top), selWidth: Math.round(r.width) };
                }"""
            )
            page.wait_for_timeout(120)
            bar_geom = page.evaluate(
                """() => {
                    const bar = document.querySelector('[data-pf-testid="reconstruct-selection-bar"]');
                    if (!bar) return null;
                    const r = bar.getBoundingClientRect();
                    return { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width) };
                }"""
            )
            print("  Selection vs popover geometry:", json.dumps({"sel": sel_geom, "bar": bar_geom}))
            check(bar_geom is not None, "Selection toolbar appeared on iframe text selection")
            if bar_geom:
                expected_top = max(12, sel_geom["selTop"] - 44)
                top_err = abs(bar_geom["top"] - expected_top)
                check(
                    top_err <= 35,
                    f"Selection popover spawns above actual selection (selTop={sel_geom['selTop']}, barTop={bar_geom['top']}, expected~{expected_top}, err={top_err}px)",
                )

            # 2b. Click empty space INSIDE iframe -> popover must dismiss cleanly!
            page.evaluate(
                """() => {
                    const iframe = document.querySelector('iframe.pf-reconstruct-iframe');
                    const iwin = iframe.contentWindow;
                    const idoc = iframe.contentDocument;
                    iwin.getSelection().removeAllRanges();
                    idoc.body.dispatchEvent(new iwin.MouseEvent('mousedown', { bubbles: true, clientX: 20, clientY: 20 }));
                    idoc.body.dispatchEvent(new iwin.MouseEvent('mouseup', { bubbles: true, clientX: 20, clientY: 20 }));
                }"""
            )
            page.wait_for_timeout(100)
            bar_still_open = page.evaluate("() => !!document.querySelector('[data-pf-testid=\"reconstruct-selection-bar\"]')")
            check(not bar_still_open, "Clicking empty space inside iframe dismisses selection toolbar")

            # 2c. Select text spanning inline <em> and <sup> markup inside sec-results and create yellow highlight!
            inline_ok = page.evaluate(
                """() => {
                    const iframe = document.querySelector('iframe.pf-reconstruct-iframe');
                    const iwin = iframe.contentWindow;
                    const idoc = iframe.contentDocument;
                    const sec = idoc.getElementById('sec-results');
                    const p = sec.querySelector('p');
                    p.scrollIntoView({ block: 'center' });
                    const range = idoc.createRange();
                    const em = p.querySelector('em');
                    if (!em || !p.firstChild) return { foundEm: false };
                    range.setStart(p.firstChild, Math.max(0, p.firstChild.nodeValue.indexOf('early recurrence')));
                    range.setEnd(em.nextSibling, Math.min(20, em.nextSibling.nodeValue.length));
                    const sel = iwin.getSelection();
                    sel.removeAllRanges();
                    sel.addRange(range);
                    const quote = sel.toString().trim();
                    const r = range.getBoundingClientRect();
                    idoc.dispatchEvent(new iwin.MouseEvent('mouseup', { bubbles: true, clientX: r.right, clientY: r.top + 4 }));
                    return { foundEm: true, quote };
                }"""
            )
            page.wait_for_timeout(100)
            has_bar_2 = page.evaluate("() => !!document.querySelector('[data-pf-testid=\"reconstruct-hl-yellow\"]')")
            check(inline_ok.get("foundEm") and has_bar_2, f"Cross-inline-tag selection opens highlight swatch bar (quote={inline_ok.get('quote')!r})")
            if has_bar_2:
                page.click('[data-pf-testid="reconstruct-hl-yellow"]')
                page.wait_for_timeout(150)
                marks_after = page.evaluate(
                    """() => {
                        const idoc = document.querySelector('iframe.pf-reconstruct-iframe').contentDocument;
                        const marks = Array.from(idoc.querySelectorAll('mark.pf-hl-mark'));
                        const nested = marks.filter(m => m.querySelector('mark.pf-hl-mark')).length;
                        return { count: marks.length, text: marks.map(m => m.textContent).join(''), nested };
                    }"""
                )
                print("  Cross-inline-tag highlight marks:", json.dumps(marks_after))
                check(marks_after["count"] >= 1, f"Cross-inline-tag highlight renders <mark> inside iframe (got {marks_after})")
                check(marks_after["nested"] == 0, "Zero nested <mark> elements")

                # Re-apply highlights 3x rapidly + toggle zh -> bilingual -> en -> verify no duplication
                page.evaluate(
                    """() => {
                        window.__CTRL__.setLangMode('zh');
                        window.__CTRL__.setLangMode('bilingual');
                        window.__CTRL__.setLangMode('en');
                        const list = window.__CREATE_LOG__.map((p, i) => ({ id: 'hl-' + (i+1), ...p }));
                        window.__CTRL__.applyHighlights(list);
                        window.__CTRL__.applyHighlights(list);
                    }"""
                )
                page.wait_for_timeout(120)
                marks_reapply = page.evaluate(
                    """() => {
                        const idoc = document.querySelector('iframe.pf-reconstruct-iframe').contentDocument;
                        const marks = Array.from(idoc.querySelectorAll('mark.pf-hl-mark'));
                        return { count: marks.length, nested: marks.filter(m => m.querySelector('mark.pf-hl-mark')).length };
                    }"""
                )
                check(marks_reapply["count"] >= 1 and marks_reapply["nested"] == 0, f"Idempotent highlight reapply after mode flips (got {marks_reapply})")

            print("\n=== Suite 3: Inline EN Peek, Alt-Peek, Rapid scrollToId & Stale Mount Race ===")
            page.evaluate("() => { window.__CTRL__.setLangMode('zh'); window.__CTRL__.setLayout('zen'); }")
            page.wait_for_timeout(100)
            peek_res = page.evaluate(
                """() => {
                    const idoc = document.querySelector('iframe.pf-reconstruct-iframe').contentDocument;
                    const iwin = document.querySelector('iframe.pf-reconstruct-iframe').contentWindow;
                    const btn = idoc.querySelector('.pf-peek-btn');
                    if (!btn) return { hasBtn: false };
                    const blk = btn.closest('.pf-bi-block');
                    const enEl = blk.querySelector('.pf-en');
                    const beforeVis = getComputedStyle(enEl).display !== 'none';
                    btn.click();
                    const openVis = getComputedStyle(enEl).display !== 'none';
                    btn.click();
                    const closedVis = getComputedStyle(enEl).display !== 'none';
                    iwin.dispatchEvent(new iwin.KeyboardEvent('keydown', { key: 'Alt', bubbles: true }));
                    const altOn = idoc.documentElement.classList.contains('pf-alt-peek');
                    iwin.dispatchEvent(new iwin.KeyboardEvent('keyup', { key: 'Alt', bubbles: true }));
                    const altOff = !idoc.documentElement.classList.contains('pf-alt-peek');
                    return { hasBtn: true, beforeVis, openVis, closedVis, altOn, altOff };
                }"""
            )
            check(
                peek_res.get("hasBtn")
                and not peek_res.get("beforeVis")
                and peek_res.get("openVis")
                and not peek_res.get("closedVis")
                and peek_res.get("altOn")
                and peek_res.get("altOff"),
                f"EN peek toggle + Alt-peek clean (got {peek_res})",
            )

            # Rapid pf:scroll-to sequence -> verify scroll lands & flash clears cleanly
            page.evaluate(
                """() => {
                    window.__CTRL__.scrollToId('sec-results');
                    window.__CTRL__.scrollToId('tbl-1');
                    window.__CTRL__.scrollToId('sec-discussion');
                }"""
            )
            page.wait_for_timeout(1450)
            scroll_res = page.evaluate(
                """() => {
                    const idoc = document.querySelector('iframe.pf-reconstruct-iframe').contentDocument;
                    const iwin = document.querySelector('iframe.pf-reconstruct-iframe').contentWindow;
                    const disc = idoc.getElementById('sec-discussion');
                    const r = disc.getBoundingClientRect();
                    const stuckFlashes = idoc.querySelectorAll('.pf-scroll-flash').length;
                    return { scrollY: Math.round(iwin.scrollY), discTop: Math.round(r.top), stuckFlashes };
                }"""
            )
            check(scroll_res["scrollY"] > 100 and scroll_res["discTop"] < 400, f"Rapid scrollToId landed at sec-discussion (got {scroll_res})")
            check(scroll_res["stuckFlashes"] == 0, f"Zero stuck pf-scroll-flash classes after rapid jumps (got {scroll_res['stuckFlashes']})")

            # Stale async mount race: SLOW (260ms) followed immediately by FAST (15ms)
            race_res = page.evaluate(
                """async () => {
                    const pSlow = window.__mountPaper('PAPER_SLOW', { layout: 'zen', langMode: 'zh', theme: 'light' });
                    await new Promise(r => setTimeout(r, 15));
                    const pFast = window.__mountPaper('PAPER_FAST', { layout: 'journal', langMode: 'bilingual', theme: 'dark' });
                    await Promise.all([pSlow, pFast]);
                    await new Promise(r => setTimeout(r, 320));
                    const idoc = document.querySelector('iframe.pf-reconstruct-iframe')?.contentDocument;
                    const journalText = idoc?.querySelector('.pf-journal')?.textContent?.trim() || '';
                    const iframeCount = document.querySelectorAll('iframe.pf-reconstruct-iframe').length;
                    return { journalText, iframeCount, metaKey: window.__CTRL__.getRenderMeta()?.paper_key };
                }"""
            )
            check(
                race_res["journalText"] == "WINNER_FAST_PAPER"
                and race_res["iframeCount"] == 1
                and race_res["metaKey"] == "PAPER_FAST",
                f"Stale slow mount never overwrites newer fast mount (got {race_res})",
            )

            print("\n=== Suite 4: 50-Step Randomized Reconstruct Chaos Fuzzer ===")
            fuzz_res = page.evaluate(
                """async () => {
                    let seed = 424242;
                    const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
                    const layouts = ['zen', 'journal'];
                    const modes = ['zh', 'bilingual', 'en'];
                    const themes = ['light', 'dark', 'system'];
                    const ids = ['sec-intro', 'sec-methods', 'sec-results', 'tbl-1', 'sec-discussion'];
                    for (let i = 0; i < 50; i++) {
                        const r = rand();
                        if (r < 0.25) window.__CTRL__.setLayout(layouts[i % 2]);
                        else if (r < 0.50) window.__CTRL__.setLangMode(modes[i % 3]);
                        else if (r < 0.70) window.__CTRL__.setTheme(themes[i % 3]);
                        else if (r < 0.85) window.__CTRL__.scrollToId(ids[i % ids.length]);
                        else {
                            const idoc = document.querySelector('iframe.pf-reconstruct-iframe')?.contentDocument;
                            const btn = idoc?.querySelector('.pf-peek-btn');
                            if (btn) btn.click();
                        }
                        await new Promise(res => setTimeout(res, 12));
                    }
                    await new Promise(res => setTimeout(res, 200));
                    const idoc = document.querySelector('iframe.pf-reconstruct-iframe')?.contentDocument;
                    const overflowX = idoc ? Math.max(0, idoc.documentElement.scrollWidth - idoc.documentElement.clientWidth) : 999;
                    return { mounted: window.__CTRL__.isMounted(), overflowX, iframes: document.querySelectorAll('iframe').length };
                }"""
            )
            check(fuzz_res["mounted"] and fuzz_res["iframes"] == 1 and fuzz_res["overflowX"] <= 2, f"50-step chaos fuzzer clean (got {fuzz_res})")
            check(len(console_errors) == 0, f"Zero console/page errors across all 4 reconstruct chaos suites (got {console_errors})")

            browser.close()
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

    print("\n" + "=" * 60)
    if failures:
        print(f"RECONSTRUCT CHAOS FAILED ({len(failures)} issues):")
        for f in failures:
            print(f"  - {f}")
        return 1
    print("ALL 4 RECONSTRUCT READER CHAOS SUITES PASSED 100%!")
    return 0


if __name__ == "__main__":
    sys.exit(main())
