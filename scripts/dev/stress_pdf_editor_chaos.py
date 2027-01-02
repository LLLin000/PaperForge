#!/usr/bin/env python3
"""Brutal Real-Chromium PDF Editor Chaos & Physics Stress Suite.

Bundles the live `paperforge/plugin/src/views/pdf-annotator.ts` + `styles.css`
with an Obsidian browser shim using `esbuild`, mounts `PaperForgePdfView` in
real headless Chromium via Playwright, and executes 6 torture suites:

  1. Brutal Ctrl+Wheel zoom chaos (off-center anchor, multi-burst, fitWidth fight,
     350% -> 50% -> 100%, frame latency & pixel-exact anchor jump measurement)
  2. Translated overlay under violent zoom + scroll + Alt-peek
  3. Side-by-side page-locked scroll sync + zoom + resize
  4. Dark / Sepia / Paper multi-page pixel luminance audit (Page 1 text,
     Page 2 48%-MRI figures, Page 3 mixed) across original/translated/side_by_side
  5. Exhaustive toolbar / sidebar / markup / reconstruct button clicking
  6. 60-step randomized chaos fuzzer

Usage:
  python scripts/dev/stress_pdf_editor_chaos.py
"""

from __future__ import annotations

import json
import pathlib
import subprocess
import sys
import tempfile

from playwright.sync_api import sync_playwright

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
PLUGIN_DIR = REPO_ROOT / "paperforge" / "plugin"
PDF_VIEW_TS = PLUGIN_DIR / "src" / "views" / "pdf-annotator.ts"
STYLES_CSS = PLUGIN_DIR / "styles.css"

SHIM_TS = r"""
const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
if (typeof proto.empty !== "function") {
  proto.empty = function (this: HTMLElement) { this.textContent = ""; };
}
if (typeof proto.addClass !== "function") {
  proto.addClass = function (this: HTMLElement, ...cls: string[]) {
    for (const c of cls) for (const t of String(c || "").split(/\s+/).filter(Boolean)) this.classList.add(t);
  };
}
if (typeof proto.removeClass !== "function") {
  proto.removeClass = function (this: HTMLElement, ...cls: string[]) {
    for (const c of cls) for (const t of String(c || "").split(/\s+/).filter(Boolean)) this.classList.remove(t);
  };
}
if (typeof proto.toggleClass !== "function") {
  proto.toggleClass = function (this: HTMLElement, cls: string, force?: boolean) { this.classList.toggle(cls, force); };
}
if (typeof proto.setText !== "function") {
  proto.setText = function (this: HTMLElement, text: string) { this.textContent = text; };
}
if (typeof proto.createEl !== "function") {
  proto.createEl = function (this: HTMLElement, tag: string, opts?: any, cb?: (el: HTMLElement) => void) {
    const el = this.ownerDocument.createElement(tag);
    if (opts?.cls) for (const c of String(opts.cls).split(/\s+/).filter(Boolean)) el.classList.add(c);
    if (opts?.text !== undefined) el.textContent = String(opts.text);
    if (opts?.type && "type" in el) (el as HTMLInputElement).type = opts.type;
    if (opts?.value !== undefined && "value" in el) (el as HTMLInputElement).value = opts.value;
    if (opts?.placeholder !== undefined && "placeholder" in el) (el as HTMLInputElement).placeholder = opts.placeholder;
    if (opts?.attr) for (const [k, v] of Object.entries(opts.attr)) if (v != null) el.setAttribute(k, String(v));
    this.appendChild(el);
    cb?.(el);
    return el;
  };
}
if (typeof proto.createDiv !== "function") {
  proto.createDiv = function (this: HTMLElement, opts?: any, cb?: any) { return (this as any).createEl("div", opts, cb); };
}
if (typeof proto.createSpan !== "function") {
  proto.createSpan = function (this: HTMLElement, opts?: any, cb?: any) { return (this as any).createEl("span", opts, cb); };
}

export class App {}
export class TFile {}
export class WorkspaceLeaf {}
export class Notice { constructor(_msg?: string) {} }
export class Menu {
  addItem() { return this; }
  addSeparator() { return this; }
  showAtMouseEvent() {}
}
export class ItemView {
  app: any;
  leaf: any;
  contentEl = document.createElement("div");
  containerEl = document.createElement("div");
  constructor(leaf: any) {
    this.leaf = leaf;
    this.app = leaf?.app ?? {};
    this.containerEl.appendChild(this.contentEl);
  }
  async setState() {}
  registerEvent() {}
}
export const Platform = { isWin: true, isMacOS: false, isLinux: false, resourcePathPrefix: "app://local/" };

function paintRealisticPdfPage(
  ctx: CanvasRenderingContext2D,
  pageNumber: number,
  w: number,
  h: number,
  scale: number,
  isTranslated: boolean
) {
  ctx.save();
  ctx.scale(scale, scale);
  // Crisp white paper background
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, w, h);

  // Page header
  ctx.fillStyle = "#111827";
  ctx.font = "bold 14px sans-serif";
  ctx.fillText(
    isTranslated
      ? `中文译文 第 ${pageNumber} 页 — 肩关节镜 Bankart 修复术后锚孔扩大`
      : `Page ${pageNumber} — Anchor hole enlargement after arthroscopic Bankart repair`,
    44,
    46
  );

  if (pageNumber === 2) {
    // EXACT replica of Takubo Page 2: 4 large grayscale MRI panels (~48% area)
    const panels = [
      [48, 86, 248, 182],
      [314, 86, 248, 182],
      [48, 282, 248, 182],
      [314, 282, 248, 182],
    ];
    for (const [px, py, pw, ph] of panels) {
      ctx.fillStyle = "#6e737b";
      ctx.fillRect(px, py, pw, ph);
      ctx.fillStyle = "#3f444c";
      ctx.beginPath();
      ctx.arc(px + pw * 0.5, py + ph * 0.5, Math.min(pw, ph) * 0.34, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#d5d8de";
      ctx.beginPath();
      ctx.arc(px + pw * 0.54, py + ph * 0.44, 14, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = "#1f2937";
    ctx.font = "11px sans-serif";
    for (let i = 0; i < 10; i++) {
      ctx.fillText(
        isTranslated
          ? `图 1A-D 术后 3 个月与 1 年肩关节 MRI 斜冠状位及轴位 T2 加权像（第 ${i + 1} 行）`
          : `Figure 1. High signal intensity at 7 and 9 o'clock anchor holes on oblique coronal MRI (line ${i + 1}).`,
        48,
        496 + i * 24
      );
    }
  } else {
    // Dense two-column academic text
    ctx.fillStyle = "#111827";
    ctx.font = "10.5px serif";
    for (let r = 0; r < 28; r++) {
      const y = 84 + r * 23;
      ctx.fillText(
        isTranslated
          ? `左栏第 ${r + 1} 行：可吸收缝线锚钉固定后 MRI 随访评估临床结局与骨溶解变化。`
          : `Left col row ${r + 1}: Arthroscopic Bankart repair with absorbable PANALOK anchors.`,
        44,
        y
      );
      ctx.fillText(
        isTranslated
          ? `右栏第 ${r + 1} 行：术后 19 个月随访功能稳定，未见复发脱位或软骨退变。`
          : `Right col row ${r + 1}: Follow-up at 19 months showed stable shoulder function.`,
        320,
        y
      );
    }
  }
  ctx.restore();
}

function makeFakePdfDoc(totalPages: number, isTranslated: boolean) {
  return {
    numPages: totalPages,
    getPage: async (pageNumber: number) => {
      // US-Letter 612x792 (exact dimension that broke A4 595x842 side-by-side sync!)
      const baseW = 612;
      const baseH = 792;
      return {
        getViewport: ({ scale }: { scale: number }) => ({
          width: baseW * scale,
          height: baseH * scale,
          transform: [scale, 0, 0, -scale, 0, baseH * scale],
        }),
        getOperatorList: async () => {
          if (pageNumber !== 2) {
            return { fnArray: [], argsArray: [] };
          }
          // Exact PDF.js OPS codes: save=10, restore=11, transform=12, paintImageXObject=85
          const panels = [
            [48, 86, 248, 182],
            [314, 86, 248, 182],
            [48, 282, 248, 182],
            [314, 282, 248, 182],
          ];
          const fnArray: number[] = [];
          const argsArray: unknown[] = [];
          for (const [px, py, pw, ph] of panels) {
            // Convert top-left canvas coords to PDF user-space bottom-left coords
            const pdfY = baseH - (py + ph);
            fnArray.push(10, 12, 85, 11);
            argsArray.push([], [pw, 0, 0, ph, px, pdfY], ["img_mri"], []);
          }
          return { fnArray, argsArray };
        },
        render: ({ canvasContext, viewport, transform }: { canvasContext: CanvasRenderingContext2D; viewport: { width: number; height: number }; transform?: number[] }) => {
          let done = false;
          let timer: any = null;
          let rej: any = null;
          const promise = new Promise<void>((resolve, reject) => {
            rej = reject;
            timer = setTimeout(() => {
              if (done) return;
              done = true;
              const s = viewport.width / baseW;
              // Faithful PDF.js CanvasGraphics.beginDrawing: paints white over (0,0,canvas.width,canvas.height)
              // BEFORE applying optional `transform`, so any caller that pre-mutates ctx.setTransform instead of
              // passing `transform` will immediately reproduce the black bottom-half defect!
              canvasContext.save();
              canvasContext.fillStyle = "#ffffff";
              canvasContext.fillRect(0, 0, canvasContext.canvas.width, canvasContext.canvas.height);
              canvasContext.restore();
              if (Array.isArray(transform) && transform.length === 6) {
                canvasContext.save();
                canvasContext.transform(transform[0], transform[1], transform[2], transform[3], transform[4], transform[5]);
                paintRealisticPdfPage(canvasContext, pageNumber, baseW, baseH, s, isTranslated);
                canvasContext.restore();
              } else {
                paintRealisticPdfPage(canvasContext, pageNumber, baseW, baseH, s, isTranslated);
              }
              resolve();
            }, isTranslated ? 14 : 10);
          });
          return {
            promise,
            cancel: () => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              const err = new Error("Rendering cancelled");
              err.name = "RenderingCancelledException";
              rej?.(err);
            },
          };
        },
        getTextContent: async () => ({
          items: [
            {
              str: isTranslated ? `中文第${pageNumber}页锚孔扩大` : `Page ${pageNumber} Bankart anchor`,
              transform: [11, 0, 0, 11, 44, 740],
              width: 180,
              height: 11,
              hasEOL: true,
            },
            {
              str: isTranslated ? "案例报告" : "CASE REPORTS",
              transform: [12, 0, 0, 12, 48, isTranslated ? 545 : 474],
              width: 90,
              height: 12,
              hasEOL: true,
            },
            {
              str: isTranslated ? "患者 1 临床经过说明正文内容" : "Patient 1 clinical course body text",
              transform: [10, 0, 0, 10, 48, 474],
              width: 210,
              height: 10,
              hasEOL: true,
            },
            {
              str: isTranslated ? "左栏补充讨论内容第一行" : "Left column discussion line one",
              transform: [10, 0, 0, 10, 48, 420],
              width: 210,
              height: 10,
              hasEOL: true,
            },
            {
              str: isTranslated ? "左栏补充讨论内容第二行" : "Left column discussion line two",
              transform: [10, 0, 0, 10, 48, 390],
              width: 210,
              height: 10,
              hasEOL: true,
            },
            {
              str: isTranslated ? "左栏补充讨论内容第三行" : "Left column discussion line three",
              transform: [10, 0, 0, 10, 48, 360],
              width: 210,
              height: 10,
              hasEOL: true,
            },
            {
              str: isTranslated ? "右栏临床分析段落第一行" : "Right column clinical analysis one",
              transform: [10, 0, 0, 10, 318, 540],
              width: 220,
              height: 10,
              hasEOL: true,
            },
            {
              str: isTranslated ? "右栏临床分析段落第二行" : "Right column clinical analysis two",
              transform: [10, 0, 0, 10, 318, 510],
              width: 220,
              height: 10,
              hasEOL: true,
            },
            {
              str: isTranslated ? "右栏临床分析段落第三行" : "Right column clinical analysis three",
              transform: [10, 0, 0, 10, 318, 480],
              width: 220,
              height: 10,
              hasEOL: true,
            },
            {
              str: isTranslated ? "右栏临床分析段落第四行" : "Right column clinical analysis four",
              transform: [10, 0, 0, 10, 318, 450],
              width: 220,
              height: 10,
              hasEOL: true,
            },
            {
              str: isTranslated ? "右栏临床分析段落第五行" : "Right column clinical analysis five",
              transform: [10, 0, 0, 10, 318, 420],
              width: 220,
              height: 10,
              hasEOL: true,
            },
          ],
          styles: {},
        }),
      };
    },
    destroy: async () => {},
  };
}

export async function loadPdfJs() {
  const cfg = (window as any).__PF_CHAOS_CFG__ || { pages: 6 };
  return {
    getDocument: (src: any) => {
      const isTrans = typeof src === "string" && src.includes("translated")
        || (src && typeof src === "object" && src.data);
      return {
        promise: Promise.resolve(makeFakePdfDoc(cfg.pages, Boolean(isTrans))),
      };
    },
  };
}
"""

ENTRY_TS = r"""
import { PaperForgePdfView } from __PDF_VIEW_PATH__;

(window as any).__mountChaosPdf = async function (pages: number) {
  (window as any).__PF_CHAOS_CFG__ = { pages };
  const host = document.getElementById("app")!;
  host.innerHTML = "";
  const annotations: any[] = [
    {
      ann_id: "ann_1",
      paper_id: "TAKUBO",
      page: 1,
      kind: "highlight",
      color: "yellow",
      intent: "general",
      author: "user",
      exact_text: "Anchor hole enlargement",
      comment: "",
      tags: [],
      rects: [[0.08, 0.14, 0.45, 0.18]],
      section_path: "Introduction",
      block_id: "b1",
      figure_id: "",
      crop_asset_rel: "",
      embed_wikilink: "",
      pdf_sha256: "sha",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    },
  ];
  const mockClient: any = {
    getPdfContext: async () => ({
      paper_key: "TAKUBO",
      title: "Anchor hole enlargement after arthroscopic Bankart repair",
      pdf_abs_path: "/mock/takubo.pdf",
      pdf_vault_rel: "takubo.pdf",
      is_vault_relative: true,
      page_count: pages,
      annotations,
      note_path: "Papers/Takubo.md",
      ocr_available: true,
    }),
    getPaperToc: async () => ({
      items: [
        { id: "sec-1", title: "Case Reports", level: 1, page: 1 },
        { id: "sec-2", title: "MRI Findings", level: 1, page: 2 },
        { id: "sec-3", title: "Discussion", level: 1, page: 3 },
      ],
    }),
    addAnnotation: async (_k: string, payload: any) => {
      const a = { ann_id: `ann_${annotations.length + 1}`, paper_id: "TAKUBO", ...payload };
      annotations.push(a);
      return a;
    },
    deleteAnnotation: async () => ({ ok: true }),
    updateAnnotation: async (_k: string, id: string, patch: any) => ({ ann_id: id, ...patch }),
    nativeTransStatus: async () => ({
      status: "done",
      target_lang: "zh",
      translated_pdf_path: "/mock/translated.zh.pdf",
      has_cache: true,
      pages_done: pages,
      total_pages: pages,
    }),
    nativeTransRender: async () => ({
      ok: true,
      pdf_path: "/mock/translated.zh.pdf",
      pdf_base64: "JVBERi0xLjQ=",
    }),
    reconstructStatus: async () => ({
      available: true,
      paper_key: "TAKUBO",
      preferred_source: "pfocr_bundle",
      has_bundle: true,
      has_xml: false,
      has_html: false,
    }),
    reconstructRender: async () => ({
      paper_key: "TAKUBO",
      source_kind: "pfocr_bundle",
      has_translation: true,
      html: `<!DOCTYPE html><html data-embed="obsidian" data-layout="zen" data-mode="zh"><head><meta charset="utf-8"><style>body{font-family:sans-serif;padding:24px;}</style></head><body><h1 id="sec-1">重构阅读测试</h1><p id="b1">Anchor hole enlargement after arthroscopic Bankart repair.</p></body></html>`,
      outline: [{ id: "sec-1", title: "重构阅读测试", page: 1 }],
      tables: [],
      figures: [],
    }),
  };

  const leaf: any = {
    app: {
      vault: { adapter: { getResourcePath: (p: string) => `mock://${p}` } },
      workspace: {
        trigger: () => {},
        getLeavesOfType: () => [],
      },
    },
    updateHeader: () => {},
  };
  const plugin: any = {
    settings: { trans_target_lang: "zh" },
    getClient: () => mockClient,
    openCompanionNote: async () => {},
  };

  const view = new PaperForgePdfView(leaf, plugin);
  view.contentEl.style.width = "100%";
  view.contentEl.style.height = "100%";
  host.appendChild(view.contentEl);
  await view.setState({ paperKey: "TAKUBO", page: 1 }, {});

  // Pre-register fake translated PDF document directly so translated / side_by_side
  // modes exercise the real PdfLiveTranslationController rendering & Oklab dark mode!
  const pdfjs = await (await import("obsidian" as any)).loadPdfJs();
  const transDoc = await pdfjs.getDocument("mock://translated.zh.pdf").promise;
  (view as any)._liveTrans.registerDocument("TAKUBO", "zh", "/mock/translated.zh.pdf", transDoc);
  (window as any).__PF_VIEW__ = view;
  return { pages };
};
"""


def build_bundle(tmp_dir: pathlib.Path) -> pathlib.Path:
    shim_file = tmp_dir / "obsidian_shim.ts"
    entry_file = tmp_dir / "chaos_entry.ts"
    bundle_js = tmp_dir / "chaos_bundle.js"
    shim_file.write_text(SHIM_TS, encoding="utf-8")
    entry_file.write_text(
        ENTRY_TS.replace("__PDF_VIEW_PATH__", json.dumps(str(PDF_VIEW_TS))),
        encoding="utf-8",
    )

    fs_shim = tmp_dir / "fs_shim.ts"
    fs_shim.write_text(
        "export const existsSync = () => false; export const readFileSync = () => new Uint8Array(); export const statSync = () => ({ size: 0, mtimeMs: 0 }); export default { existsSync, readFileSync, statSync };\n",
        encoding="utf-8",
    )

    build_script = tmp_dir / "run_esbuild.mjs"
    build_script.write_text(
        f"""
import esbuild from {json.dumps((PLUGIN_DIR / "node_modules" / "esbuild" / "lib" / "main.js").as_uri())};
await esbuild.build({{
  entryPoints: [{json.dumps(str(entry_file))}],
  outfile: {json.dumps(str(bundle_js))},
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2022",
  alias: {{ obsidian: {json.dumps(str(shim_file))}, fs: {json.dumps(str(fs_shim))}, "node:fs": {json.dumps(str(fs_shim))} }},
  define: {{ "process.env.NODE_ENV": '"production"' }},
}});
""",
        encoding="utf-8",
    )
    subprocess.run(["node", str(build_script)], check=True, cwd=str(PLUGIN_DIR))
    return bundle_js


def run_chaos() -> int:
    failures: list[str] = []

    def check(cond: bool, msg: str) -> None:
        if cond:
            print(f"  [PASS] {msg}")
        else:
            print(f"  [FAIL] {msg}")
            failures.append(msg)

    with tempfile.TemporaryDirectory(prefix="pf_pdf_chaos_") as td:
        tmp = pathlib.Path(td)
        bundle_js = build_bundle(tmp)
        css_text = STYLES_CSS.read_text(encoding="utf-8")
        js_text = bundle_js.read_text(encoding="utf-8")

        html = f"""<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
:root {{
  --background-primary: #ffffff;
  --background-primary-alt: #f0f2f5;
  --background-secondary: #f6f7f9;
  --background-modifier-border: #d8dde6;
  --text-normal: #14171f;
  --text-muted: #5c6473;
  --interactive-accent: #5b4bd6;
  --font-interface: "Inter", "Microsoft YaHei UI", sans-serif;
}}
html, body, #app {{ margin: 0; padding: 0; width: 100vw; height: 100vh; overflow: hidden; }}
{css_text}
</style></head>
<body class="theme-light"><div id="app"></div></body></html>"""

        with sync_playwright() as p:
            if str(pathlib.Path(__file__).resolve().parent) not in sys.path: sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
            from _pw_browser import launch_chromium; browser = launch_chromium(p)
            ctx = browser.new_context(viewport={"width": 1280, "height": 840}, device_scale_factor=2)
            page = ctx.new_page()
            console_errors: list[str] = []
            page.on("pageerror", lambda e: console_errors.append(f"pageerror: {e}"))
            page.on(
                "console",
                lambda m: console_errors.append(f"console.{m.type}: {m.text}") if m.type == "error" else None,
            )

            page.set_content(html, wait_until="load")
            page.add_script_tag(content=js_text)
            page.evaluate("() => window.__mountChaosPdf(6)")
            page.wait_for_timeout(400)

            # ─────────────────────────────────────────────────────────────
            # SUITE 1: Brutal Ctrl+Wheel Zoom Chaos ("不卡、不飞")
            # ─────────────────────────────────────────────────────────────
            print("\n=== Suite 1: Brutal Ctrl+Wheel Zoom Chaos ===")
            # Scroll to middle of Page 2 first
            page.evaluate("""() => {
              const s = document.querySelector('.pf-pdf-scroll');
              const p2 = document.querySelector('.pf-pdf-page[data-page-number="2"]');
              s.scrollTop = p2.offsetTop + 180;
            }""")
            page.wait_for_timeout(200)

            # Helper to capture document point under (cx, cy)
            zoom_report = page.evaluate("""async () => {
              const s = document.querySelector('.pf-pdf-scroll');
              const sr = s.getBoundingClientRect();
              const cx = Math.round(sr.left + sr.width * 0.68);
              const cy = Math.round(sr.top + sr.height * 0.56);

              function findDocAnchor() {
                const pages = Array.from(document.querySelectorAll('.pf-pdf-page'));
                for (const p of pages) {
                  const r = p.getBoundingClientRect();
                  if (cy >= r.top && cy <= r.bottom) {
                    return {
                      pageNum: Number(p.getAttribute('data-page-number')),
                      relX: (cx - r.left) / r.width,
                      relY: (cy - r.top) / r.height,
                      rect: { left: r.left, top: r.top, width: r.width, height: r.height },
                    };
                  }
                }
                return null;
              }

              function anchorScreenPos(a) {
                const p = document.querySelector(`.pf-pdf-page[data-page-number="${a.pageNum}"]`);
                const r = p.getBoundingClientRect();
                return { x: r.left + a.relX * r.width, y: r.top + a.relY * r.height };
              }

              const startAnchor = findDocAnchor();
              let maxMidDriftX = 0, maxMidDriftY = 0, maxTickMs = 0;
              const tickDrifts = [];

              // 20 rapid zoom-in wheel ticks (simulating fast mouse wheel spin)
              for (let i = 0; i < 20; i++) {
                const tickAnchor = findDocAnchor();
                const t0 = performance.now();
                const ev = new WheelEvent('wheel', {
                  deltaY: -100,
                  deltaMode: 0,
                  ctrlKey: true,
                  clientX: cx,
                  clientY: cy,
                  bubbles: true,
                  cancelable: true,
                });
                s.dispatchEvent(ev);
                const dt = performance.now() - t0;
                if (dt > maxTickMs) maxTickMs = dt;
                const pos = anchorScreenPos(startAnchor);
                const dy = Math.abs(pos.y - cy);
                if (dy > maxMidDriftY) maxMidDriftY = dy;
                // Horizontal scrolling is physically clamped at 0 while page fits viewport width;
                // measure horizontal anchor drift on ticks where scrollLeft is unclamped.
                let dx = 0;
                if (
                  tickAnchor &&
                  s.scrollWidth > s.clientWidth + 2 &&
                  s.scrollLeft > 1 &&
                  s.scrollLeft < s.scrollWidth - s.clientWidth - 1
                ) {
                  const tickPos = anchorScreenPos(tickAnchor);
                  dx = Math.abs(tickPos.x - cx);
                  if (dx > maxMidDriftX) maxMidDriftX = dx;
                }
                tickDrifts.push({ i, dx: +dx.toFixed(1), dy: +dy.toFixed(1) });
                await new Promise(r => setTimeout(r, 14));
              }

              const beforeCommit = anchorScreenPos(startAnchor);
              // Wait for debounce commit (ZOOM_DEBOUNCE_MS = 240ms)
              await new Promise(r => setTimeout(r, 340));
              const afterCommit = anchorScreenPos(startAnchor);
              const commitSnapX = Math.abs(afterCommit.x - beforeCommit.x);
              const commitSnapY = Math.abs(afterCommit.y - beforeCommit.y);
              const totalDriftX = Math.abs(afterCommit.x - cx);
              const totalDriftY = Math.abs(afterCommit.y - cy);

              // Now test multi-burst reversal: zoom out 15 ticks in two bursts
              const revAnchor = findDocAnchor();
              for (let i = 0; i < 8; i++) {
                s.dispatchEvent(new WheelEvent('wheel', {
                  deltaY: 100, deltaMode: 0, ctrlKey: true, clientX: cx, clientY: cy, bubbles: true, cancelable: true
                }));
                await new Promise(r => setTimeout(r, 14));
              }
              await new Promise(r => setTimeout(r, 320));
              for (let i = 0; i < 7; i++) {
                s.dispatchEvent(new WheelEvent('wheel', {
                  deltaY: 100, deltaMode: 0, ctrlKey: true, clientX: cx, clientY: cy, bubbles: true, cancelable: true
                }));
                await new Promise(r => setTimeout(r, 14));
              }
              await new Promise(r => setTimeout(r, 340));
              const afterRev = anchorScreenPos(revAnchor);
              const revDriftY = Math.abs(afterRev.y - cy);

              const stage = document.querySelector('.pf-pdf-pages-stage');
              return {
                startPage: startAnchor?.pageNum,
                maxMidDriftX: +maxMidDriftX.toFixed(1),
                maxMidDriftY: +maxMidDriftY.toFixed(1),
                commitSnapX: +commitSnapX.toFixed(1),
                commitSnapY: +commitSnapY.toFixed(1),
                totalDriftX: +totalDriftX.toFixed(1),
                totalDriftY: +totalDriftY.toFixed(1),
                revDriftY: +revDriftY.toFixed(1),
                maxTickMs: +maxTickMs.toFixed(2),
                leftoverTransform: stage?.style.transform || "",
                scale: window.__PF_VIEW__.getScale(),
                fitWidthAfterWheel: window.__PF_VIEW__.getFitWidth(),
              };
            }""")
            print("  Zoom report:", json.dumps(zoom_report))
            check(
                zoom_report["maxMidDriftX"] <= 8.0 and zoom_report["maxMidDriftY"] <= 8.0,
                f"Mid-burst Ctrl+Wheel drift <= 8px (got dx={zoom_report['maxMidDriftX']}px, dy={zoom_report['maxMidDriftY']}px)",
            )
            check(
                zoom_report["commitSnapX"] <= 12.0 and zoom_report["commitSnapY"] <= 12.0,
                f"Commit snap jump <= 12px (got snapX={zoom_report['commitSnapX']}px, snapY={zoom_report['commitSnapY']}px)",
            )
            check(
                zoom_report["totalDriftY"] <= 16.0,
                f"Post-zoom vertical anchor drift <= 16px (got {zoom_report['totalDriftY']}px)",
            )
            check(
                zoom_report["revDriftY"] <= 20.0,
                f"Multi-burst reversal vertical drift <= 20px (got {zoom_report['revDriftY']}px)",
            )
            check(
                zoom_report["maxTickMs"] <= 25.0,
                f"Wheel handler main-thread time <= 25ms (got {zoom_report['maxTickMs']}ms)",
            )
            check(
                zoom_report["leftoverTransform"] == "",
                f"Zero leftover CSS transform on stage (got {zoom_report['leftoverTransform']!r})",
            )
            check(
                zoom_report["fitWidthAfterWheel"] is False,
                f"Ctrl+Wheel disables fitWidth so ResizeObserver never snaps zoom back (got fitWidth={zoom_report['fitWidthAfterWheel']})",
            )

            # Test 1D-bis: Windows smooth-wheel invariance + PDF.js #7022 scroll-momentum guard
            smooth_zoom = page.evaluate("""async () => {
              const v = window.__PF_VIEW__;
              const s = document.querySelector('.pf-pdf-scroll');
              const sr = s.getBoundingClientRect();
              const cx = sr.left + sr.width * 0.5;
              const cy = sr.top + sr.height * 0.45;
              v._setScaleAnchored(1.0, cx, cy, false);
              await new Promise(r => setTimeout(r, 80));
              // Wait >160ms so momentum guard is clear, then hold Control + 5 smooth-wheel ticks of -20px (= -100px total)
              await new Promise(r => setTimeout(r, 170));
              window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true, bubbles: true }));
              for (let i = 0; i < 5; i++) {
                s.dispatchEvent(new WheelEvent('wheel', {
                  ctrlKey: true, deltaY: -20, deltaMode: 0, clientX: cx, clientY: cy, bubbles: true, cancelable: true
                }));
                await new Promise(r => setTimeout(r, 12));
              }
              await new Promise(r => setTimeout(r, 200));
              const afterSmooth = v.getScale();
              // Now simulate plain scroll followed immediately (20ms) by Ctrl+Wheel -> momentum guard MUST ignore it
              window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Control', ctrlKey: false, bubbles: true }));
              s.dispatchEvent(new WheelEvent('wheel', {
                ctrlKey: false, deltaY: 60, deltaMode: 0, clientX: cx, clientY: cy, bubbles: true, cancelable: true
              }));
              await new Promise(r => setTimeout(r, 20));
              window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true, bubbles: true }));
              s.dispatchEvent(new WheelEvent('wheel', {
                ctrlKey: true, deltaY: -100, deltaMode: 0, clientX: cx, clientY: cy, bubbles: true, cancelable: true
              }));
              await new Promise(r => setTimeout(r, 180));
              const afterMomentumGuard = v.getScale();
              window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Control', ctrlKey: false, bubbles: true }));
              return { afterSmooth: +afterSmooth.toFixed(3), afterMomentumGuard: +afterMomentumGuard.toFixed(3) };
            }""")
            print("  Smooth wheel & momentum guard:", json.dumps(smooth_zoom))
            check(
                1.07 <= smooth_zoom["afterSmooth"] <= 1.16,
                f"5x-20px Windows smooth Ctrl+Wheel scales ~1.11x (never explodes to 1.66x+; got {smooth_zoom['afterSmooth']}x)",
            )
            check(
                abs(smooth_zoom["afterMomentumGuard"] - smooth_zoom["afterSmooth"]) <= 0.005,
                f"PDF.js #7022 scroll-momentum guard blocks Ctrl+Wheel within 150ms of plain scroll ({smooth_zoom})",
            )

            # Test 1D-ter: Single-row 40px PDF toolbar across realistic pane widths (1280, 950, 850, 680px)
            tb_results = []
            for w_px in (1280, 950, 850, 680):
                page.set_viewport_size({"width": w_px, "height": 840})
                page.wait_for_timeout(100)
                r = page.evaluate("""() => {
                  const tb = document.querySelector('.pf-pdf-toolbar');
                  if (!tb) return { ok: false };
                  const tr = tb.getBoundingClientRect();
                  const vis = Array.from(tb.querySelectorAll('button, input')).filter(el => {
                    const br = el.getBoundingClientRect();
                    return br.width > 0 && br.height > 0 && getComputedStyle(el).display !== 'none';
                  });
                  const tops = vis.map(el => el.getBoundingClientRect().top);
                  const rowSpread = tops.length ? Math.round(Math.max(...tops) - Math.min(...tops)) : 0;
                  return { ok: true, height: Math.round(tr.height), rowSpread, visibleCount: vis.length };
                }""")
                r["width"] = w_px
                tb_results.append(r)
            page.set_viewport_size({"width": 1280, "height": 840})
            page.wait_for_timeout(100)
            print("  Toolbar single-row audit:", json.dumps(tb_results))
            for tr in tb_results:
                check(
                    tr.get("ok") and tr.get("height", 99) <= 42 and tr.get("rowSpread", 99) <= 10,
                    f"PDF toolbar stays single-row <=42px at {tr['width']}px width ({tr})",
                )

            # Test 1E: REAL-WORLD FIT-WIDTH FIGHT!
            # Real PDFs auto-enable fitWidth=true on open. Ctrl+Wheel MUST disable fitWidth
            # so subsequent container resize / scrollbar changes NEVER snap zoom back!
            fit_fight = page.evaluate("""async () => {
              const v = window.__PF_VIEW__;
              const s = document.querySelector('.pf-pdf-scroll');
              v.setFitWidth(true);
              await new Promise(r => setTimeout(r, 80));
              const beforeScale = v.getScale();
              const sr = s.getBoundingClientRect();
              for (let i = 0; i < 8; i++) {
                s.dispatchEvent(new WheelEvent('wheel', {
                  deltaY: -100, deltaMode: 0, ctrlKey: true,
                  clientX: sr.left + sr.width * 0.5, clientY: sr.top + sr.height * 0.5,
                  bubbles: true, cancelable: true
                }));
                await new Promise(r => setTimeout(r, 15));
              }
              await new Promise(r => setTimeout(r, 340));
              const afterWheelScale = v.getScale();
              const fitWidthFlag = v.getFitWidth();
              // Simulate a 24px container resize (like scrollbar / sidebar / split pane)
              const app = document.getElementById('app');
              app.style.width = '1240px';
              await new Promise(r => setTimeout(r, 220));
              const afterResizeScale = v.getScale();
              app.style.width = '100vw';
              await new Promise(r => setTimeout(r, 100));
              return {
                beforeScale: +beforeScale.toFixed(3),
                afterWheelScale: +afterWheelScale.toFixed(3),
                afterResizeScale: +afterResizeScale.toFixed(3),
                fitWidthFlag,
                snappedBack: Math.abs(afterResizeScale - afterWheelScale) > 0.05,
              };
            }""")
            print("  FitWidth fight report:", json.dumps(fit_fight))
            check(
                fit_fight["fitWidthFlag"] is False and not fit_fight["snappedBack"],
                f"fitWidth=true + Ctrl+Wheel + resize stays zoomed (before={fit_fight['beforeScale']}, afterWheel={fit_fight['afterWheelScale']}, afterResize={fit_fight['afterResizeScale']}, fitWidth={fit_fight['fitWidthFlag']})",
            )

            # Test 1F: Multi-flick Dark-Mode Ctrl+Wheel from Page 1, Page 3, Page 6
            edge_zoom = page.evaluate("""async () => {
              const v = window.__PF_VIEW__;
              const s = document.querySelector('.pf-pdf-scroll');
              v._setScaleAnchored(1.25, undefined, undefined, false);
              v.setReadingTheme('dark');
              await new Promise(r => setTimeout(r, 180));
              const results = [];
              for (const [label, targetPage, fracX, fracY] of [
                ['P1-mid', 1, 0.32, 0.45],
                ['P3-mid-right', 3, 0.72, 0.52],
                ['P6-bottom', 6, 0.50, 0.78],
              ]) {
                const pEl = document.querySelector(`.pf-pdf-page[data-page-number="${targetPage}"]`);
                s.scrollTop = Math.max(0, pEl.offsetTop - 40);
                s.scrollLeft = 0;
                s.dispatchEvent(new Event('scroll'));
                await new Promise(r => setTimeout(r, 140));
                const sr = s.getBoundingClientRect();
                const cx = Math.round(sr.left + sr.width * fracX);
                const cy = Math.round(sr.top + sr.height * fracY);
                const pr0 = pEl.getBoundingClientRect();
                const relX = (cx - pr0.left) / pr0.width;
                const relY = (cy - pr0.top) / pr0.height;
                let maxJumpY = 0;
                // 3 human wheel flicks separated by 180ms (within 240ms debounce -> zero mid-flick commit stall!)
                for (let flick = 0; flick < 3; flick++) {
                  for (let t = 0; t < 4; t++) {
                    s.dispatchEvent(new WheelEvent('wheel', {
                      deltaY: flick === 2 ? 100 : -100, deltaMode: 0, ctrlKey: true,
                      clientX: cx, clientY: cy, bubbles: true, cancelable: true
                    }));
                    await new Promise(r => setTimeout(r, 16));
                  }
                  await new Promise(r => setTimeout(r, 180));
                  const prNow = pEl.getBoundingClientRect();
                  const curY = prNow.top + relY * prNow.height;
                  const dy = Math.abs(curY - cy);
                  if (dy > maxJumpY) maxJumpY = dy;
                }
                await new Promise(r => setTimeout(r, 340));
                const prEnd = pEl.getBoundingClientRect();
                const endY = prEnd.top + relY * prEnd.height;
                results.push({ label, maxJumpY: +maxJumpY.toFixed(1), endDriftY: +Math.abs(endY - cy).toFixed(1) });
              }
              v.setReadingTheme('paper');
              await new Promise(r => setTimeout(r, 180));
              return results;
            }""")
            print("  Edge/Dark multi-flick zoom:", json.dumps(edge_zoom))
            for er in edge_zoom:
                check(
                    er["maxJumpY"] <= 16.0 and er["endDriftY"] <= 16.0,
                    f"Multi-flick Dark zoom [{er['label']}] stays anchored (maxJumpY={er['maxJumpY']}px, endDriftY={er['endDriftY']}px)",
                )

            # ─────────────────────────────────────────────────────────────
            # SUITE 2: Translated Overlay Under Brutal Zoom + Alt-Peek
            # ─────────────────────────────────────────────────────────────
            print("\n=== Suite 2: Translated Overlay Under Brutal Zoom ===")
            trans_report = page.evaluate("""async () => {
              const v = window.__PF_VIEW__;
              v._liveTrans.setMode('translated');
              await v._liveTrans.ensureLoadedAndRender(
                async () => v._liveTrans._dc.get(v._liveTrans.getCurrentCacheKey()).doc,
                [1, 2],
                v.getScale()
              );
              await new Promise(r => setTimeout(r, 150));

              const s = document.querySelector('.pf-pdf-scroll');
              const sr = s.getBoundingClientRect();
              // Violently zoom to >200% via Ctrl+Wheel
              for (let i = 0; i < 12; i++) {
                s.dispatchEvent(new WheelEvent('wheel', {
                  deltaY: -100, deltaMode: 0, ctrlKey: true,
                  clientX: sr.left + sr.width / 2, clientY: sr.top + sr.height / 2,
                  bubbles: true, cancelable: true
                }));
                await new Promise(r => setTimeout(r, 12));
              }
              await new Promise(r => setTimeout(r, 320));

              const pages = [1, 2].map(p => {
                const pEl = document.querySelector(`.pf-pdf-page[data-page-number="${p}"]`);
                const sCan = pEl?.querySelector('.pf-pdf-canvas');
                const tCan = pEl?.querySelector('.pf-trans-pdf-canvas');
                const sr2 = sCan?.getBoundingClientRect();
                const tr = tCan?.getBoundingClientRect();
                return {
                  p,
                  hasTrans: Boolean(tCan),
                  wDiff: sr2 && tr ? +Math.abs(sr2.width - tr.width).toFixed(1) : -1,
                  hDiff: sr2 && tr ? +Math.abs(sr2.height - tr.height).toFixed(1) : -1,
                  leftDiff: sr2 && tr ? +Math.abs(sr2.left - tr.left).toFixed(1) : -1,
                  topDiff: sr2 && tr ? +Math.abs(sr2.top - tr.top).toFixed(1) : -1,
                  backingW: tCan?.width || 0,
                };
              });

              // Alt-peek toggle test
              window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
              await new Promise(r => setTimeout(r, 30));
              const altOn = document.querySelector('.pf-pdf-view')?.classList.contains('is-alt-reveal');
              window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }));
              await new Promise(r => setTimeout(r, 30));
              const altOff = !document.querySelector('.pf-pdf-view')?.classList.contains('is-alt-reveal');

              return { scale: v.getScale(), pages, altOn, altOff };
            }""")
            print("  Translated zoom report:", json.dumps(trans_report))
            for pr in trans_report["pages"]:
                check(
                    pr["hasTrans"]
                    and pr["wDiff"] <= 1.5
                    and pr["hDiff"] <= 1.5
                    and pr["leftDiff"] <= 1.5
                    and pr["topDiff"] <= 1.5,
                    f"Page {pr['p']} translated canvas matches pageEl 100% after zoom (wDiff={pr['wDiff']}, hDiff={pr['hDiff']}, backingW={pr['backingW']})",
                )
            check(trans_report["altOn"] and trans_report["altOff"], "Alt-peek toggles cleanly on and off")

            # 2a-tile. Verify Tier-2 Viewport Hi-Res Tile mounts at 400% zoom, zero black-half on bottom scroll,
            # multi-page boundary tiling at 250%, and clears at 100%
            tile_report = page.evaluate("""async () => {
              const v = window.__PF_VIEW__;
              const s = document.querySelector('.pf-pdf-scroll');
              // 7a-pre. PF-P1-04 + SR-13: Auto-focus on open & pressing 'z' at fit-width defaults to LEFT column
              v._focusPdfSurface();
              const focusedContent = document.activeElement === v.contentEl;
              v.setFitWidth(true);
              await new Promise(r => setTimeout(r, 140));
              v._toggleSmartColumnZoom(1);
              await new Promise(r => setTimeout(r, 200));
              const zLeftColActive = Boolean(v._columnZoomActive);
              const zLeftScrollL = s.scrollLeft;
              v._toggleSmartColumnZoom(1);
              await new Promise(r => setTimeout(r, 160));

              // 7a. Smart 2-Col Focus via Alt+dblclick on right column
              const p1 = document.querySelector('.pf-pdf-page[data-page-number="1"]');
              const sampleBottomLum = (can) => {
                if (!can || !can.width || !can.height) return -1;
                const ctx = can.getContext('2d');
                if (!ctx) return -1;
                const y = Math.max(0, Math.floor(can.height * 0.85));
                const h = Math.max(1, Math.min(20, can.height - y));
                const d = ctx.getImageData(0, y, can.width, h).data;
                let sum = 0;
                for (let i = 0; i < d.length; i += 4) {
                  sum += (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) / 255;
                }
                return +(sum / (d.length / 4)).toFixed(3);
              };
              // Scroll into the lower half of Page 1 at 400% (exact repro of black bottom-half bug!)
              v._setScaleAnchored(4.0, undefined, undefined, false);
              await new Promise(r => setTimeout(r, 200));
              if (s && p1) {
                s.scrollTop = p1.offsetTop + Math.floor(p1.offsetHeight * 0.62);
                s.dispatchEvent(new Event('scroll'));
              }
              await new Promise(r => setTimeout(r, 320));
              const tile = document.querySelector('[data-pf-testid="pdf-hi-res-tile"]');
              const baseTrans = p1?.querySelector('.pf-trans-pdf-canvas');
              const tilePx = tile ? tile.width * tile.height : 0;
              const tileW = tile ? parseFloat(tile.style.width || '0') : 0;
              const tileH = tile ? parseFloat(tile.style.height || '0') : 0;
              const isTransTile = tile ? tile.classList.contains('is-trans-tile') : false;
              const baseBottomLum = sampleBottomLum(baseTrans);
              const tileBottomLum = sampleBottomLum(tile);

              // Scroll to straddle Page 1 bottom + Page 2 top at 250% -> both pages get crisp tiles
              v._setScaleAnchored(2.5, undefined, undefined, false);
              await new Promise(r => setTimeout(r, 120));
              if (s && p1) {
                s.scrollTop = p1.offsetTop + p1.offsetHeight - Math.floor(s.clientHeight * 0.5);
                s.dispatchEvent(new Event('scroll'));
              }
              await new Promise(r => setTimeout(r, 420));
              const straddleTiles = document.querySelectorAll('[data-pf-testid="pdf-hi-res-tile"]').length;

              // Zoom back to 1.0x -> all tiles must immediately unmount
              v._setScaleAnchored(1.0, undefined, undefined, false);
              await new Promise(r => setTimeout(r, 80));
              const tileAfterReset = document.querySelector('[data-pf-testid="pdf-hi-res-tile"]');
              return {
                hasTile: !!tile,
                tilePx,
                tileW,
                tileH,
                isTransTile,
                baseBottomLum,
                tileBottomLum,
                straddleTiles,
                clearedAt1x: !tileAfterReset,
              };
            }""")
            print("  Hi-Res Tile 400% report:", json.dumps(tile_report))
            check(
                tile_report["hasTile"]
                and 0 < tile_report["tilePx"] <= 3_100_000
                and tile_report["isTransTile"]
                and tile_report["baseBottomLum"] >= 0.70
                and tile_report["tileBottomLum"] >= 0.85
                and tile_report["straddleTiles"] >= 2
                and tile_report["clearedAt1x"],
                f"Tier-2 Viewport Hi-Res Tile: crisp white at 400% bottom scroll (baseLum={tile_report['baseBottomLum']}, tileLum={tile_report['tileBottomLum']}), multi-page straddle ({tile_report['straddleTiles']} tiles), & clean 1x reset ({tile_report})",
            )

            # 2b. Outline jump highlight in translated Chinese mode snaps onto elastic-shifted Chinese heading (y~30% vs English y=39%)!
            outline_snap = page.evaluate("""async () => {
              const v = window.__PF_VIEW__;
              v._liveTrans.setMode('translated');
              await v._ensureTransPageTextModel(1);
              v.focusEvidenceAnchor(1, [[0.08, 0.39, 0.28, 0.41]], 'CASE REPORTS');
              await new Promise(r => setTimeout(r, 80));
              const box = document.querySelector('[data-page-number="1"] .pf-pdf-evidence-focus-box');
              const topPct = box ? parseFloat(box.style.top || '99') : -1;
              v._clearEvidenceFocus();
              return { hasBox: !!box, topPct };
            }""")
            print("  Translated outline jump snap:", json.dumps(outline_snap))
            check(
                outline_snap["hasBox"] and 27.0 <= outline_snap["topPct"] <= 33.0,
                f"Translated outline jump snaps onto shifted Chinese heading (~30%, NOT stale English 39%; got {outline_snap['topPct']}%)",
            )

            # ─────────────────────────────────────────────────────────────
            # SUITE 3: Side-by-Side Page-Locked Scroll Sync + Zoom
            # ─────────────────────────────────────────────────────────────
            print("\n=== Suite 3: Side-by-Side Page-Locked Scroll Sync ===")
            sbs_report = page.evaluate("""async () => {
              const v = window.__PF_VIEW__;
              v.setFitWidth(true);
              await new Promise(r => setTimeout(r, 100));
              v._liveTrans.setMode('side_by_side');
              await v._liveTrans.ensureLoadedAndRender(
                async () => v._liveTrans._dc.get(v._liveTrans.getCurrentCacheKey()).doc,
                [1, 2],
                v.getScale()
              );
              await new Promise(r => setTimeout(r, 200));

              const leftS = document.querySelector('.pf-pdf-scroll');
              const rightS = document.querySelector('.pf-trans-sbs-scroll');

              function topPageFrac(scroller, sel) {
                const sr = scroller.getBoundingClientRect();
                const els = Array.from(scroller.querySelectorAll(sel));
                for (const el of els) {
                  const r = el.getBoundingClientRect();
                  if (r.bottom > sr.top + 4) {
                    const p = Number(el.getAttribute('data-page-number'));
                    const frac = Math.max(0, Math.min(1, (sr.top - r.top) / Math.max(1, r.height)));
                    return { p, frac: +frac.toFixed(3) };
                  }
                }
                return { p: -1, frac: -1 };
              }

              const stops = [];
              const maxL = Math.max(1, leftS.scrollHeight - leftS.clientHeight);
              for (const ratio of [0.0, 0.18, 0.35, 0.55, 0.78, 0.95, 0.25]) {
                leftS.scrollTop = Math.round(ratio * maxL);
                leftS.dispatchEvent(new Event('scroll'));
                await new Promise(r => setTimeout(r, 40));
                const L = topPageFrac(leftS, '.pf-pdf-page');
                const R = topPageFrac(rightS, '.pf-trans-sbs-page-wrap');
                stops.push({
                  ratio,
                  L,
                  R,
                  samePage: L.p === R.p,
                  fracDiff: +(Math.abs(L.frac - R.frac)).toFixed(3),
                });
              }
              return { stops };
            }""")
            print("  Side-by-side stops:", json.dumps(sbs_report["stops"]))
            for st in sbs_report["stops"]:
                check(
                    st["samePage"] and st["fracDiff"] <= 0.06,
                    f"SBS ratio={st['ratio']}: Left={st['L']} vs Right={st['R']} (fracDiff={st['fracDiff']})",
                )

            # 3b. Side-by-side 210% Zoom Sync: right Chinese PDF MUST scale 1:1 beyond pane width and stay page-locked
            sbs_zoom = page.evaluate("""async () => {
              const v = window.__PF_VIEW__;
              const leftS = document.querySelector('.pf-pdf-scroll');
              const rightS = document.querySelector('.pf-trans-sbs-scroll');
              const leftP1 = leftS.querySelector('.pf-pdf-page[data-page-number="1"]');
              const rightP1 = rightS.querySelector('.pf-trans-sbs-page-wrap[data-page-number="1"]');
              const wBefore = rightP1 ? Math.round(rightP1.getBoundingClientRect().width) : 0;
              v._setScaleAnchored(2.1, undefined, undefined, false);
              await new Promise(r => setTimeout(r, 220));
              const lw = leftP1 ? Math.round(leftP1.getBoundingClientRect().width) : 0;
              const rw = rightP1 ? Math.round(rightP1.getBoundingClientRect().width) : 0;
              const paneW = rightS ? rightS.clientWidth : 0;
              const topDiff = Math.abs((leftS.scrollTop / Math.max(1, leftS.scrollHeight)) - (rightS.scrollTop / Math.max(1, rightS.scrollHeight)));
              return { wBefore, lw, rw, paneW, topDiff: +topDiff.toFixed(3) };
            }""")
            print("  Side-by-side 210% zoom:", json.dumps(sbs_zoom))
            check(
                sbs_zoom["rw"] > sbs_zoom["wBefore"] + 200
                and sbs_zoom["rw"] > sbs_zoom["paneW"]
                and abs(sbs_zoom["lw"] - sbs_zoom["rw"]) <= 6
                and sbs_zoom["topDiff"] <= 0.06,
                f"SBS 210% zoom scales Chinese PDF 1:1 beyond pane width with zero slide drift ({sbs_zoom})",
            )

            # ─────────────────────────────────────────────────────────────
            # SUITE 4: Dark / Sepia / Paper Multi-Page Real Pixel Luminance
            # ─────────────────────────────────────────────────────────────
            print("\n=== Suite 4: Dark / Sepia / Paper Real Pixel Luminance (incl. MRI Page 2) ===")
            theme_report = page.evaluate("""async () => {
              const v = window.__PF_VIEW__;
              // Switch back to translated mode so BOTH source & translated canvases exist
              v._liveTrans.setMode('translated');
              await v._liveTrans.ensureLoadedAndRender(
                async () => v._liveTrans._dc.get(v._liveTrans.getCurrentCacheKey()).doc,
                [1, 2, 3],
                1.0
              );
              v._setScaleAnchored(1.0, undefined, undefined, false);
              // Force render Pages 1, 2, 3
              const s = document.querySelector('.pf-pdf-scroll');
              for (const p of [1, 2, 3]) {
                const el = document.querySelector(`.pf-pdf-page[data-page-number="${p}"]`);
                s.scrollTop = el.offsetTop;
                s.dispatchEvent(new Event('scroll'));
                await new Promise(r => setTimeout(r, 120));
              }

              function sampleEffectiveBgLum(canvas) {
                if (!canvas || canvas.width < 20 || canvas.height < 20) return { lum: -1, mode: 'missing' };
                const ctx = canvas.getContext('2d');
                const d = ctx.getImageData(12, 12, 1, 1).data;
                let lum = (0.2126 * d[0] + 0.7152 * d[1] + 0.0722 * d[2]) / 255;
                const flt = getComputedStyle(canvas).filter || '';
                if (flt.includes('invert(')) {
                  lum = 1 - lum; // CSS invert darkens white pixels
                }
                return { lum: +lum.toFixed(3), mode: canvas.dataset.pfDarkMode || 'none', filter: flt };
              }

              // Enter Dark mode
              v.setReadingTheme('dark');
              await new Promise(r => setTimeout(r, 220));
              const darkSrc = [1, 2, 3].map(p => ({
                p, ...sampleEffectiveBgLum(document.querySelector(`.pf-pdf-page[data-page-number="${p}"] .pf-pdf-canvas`))
              }));
              const darkTrans = [1, 2, 3].map(p => ({
                p, ...sampleEffectiveBgLum(document.querySelector(`.pf-pdf-page[data-page-number="${p}"] .pf-trans-pdf-canvas`))
              }));

              // Now switch Dark -> Paper while scrolled on Page 3, then scroll back to Page 1!
              v.setReadingTheme('paper');
              await new Promise(r => setTimeout(r, 260));
              // Scroll back up to Page 1 so purged off-screen Page 1 re-renders fresh bright white!
              s.scrollTop = 0;
              s.dispatchEvent(new Event('scroll'));
              await new Promise(r => setTimeout(r, 260));
              const paperSrc = [1, 2, 3].map(p => ({
                p, ...sampleEffectiveBgLum(document.querySelector(`.pf-pdf-page[data-page-number="${p}"] .pf-pdf-canvas`))
              }));
              const paperTrans = [1, 2, 3].map(p => ({
                p, ...sampleEffectiveBgLum(document.querySelector(`.pf-pdf-page[data-page-number="${p}"] .pf-trans-pdf-canvas`))
              }));

              return { darkSrc, darkTrans, paperSrc, paperTrans };
            }""")
            print("  Theme luminance:", json.dumps(theme_report))
            for item in theme_report["darkSrc"]:
                check(
                    0 <= item["lum"] < 0.30,
                    f"Dark source Page {item['p']} is genuinely dark (lum={item['lum']}, mode={item['mode']})",
                )
            for item in theme_report["darkTrans"]:
                check(
                    0 <= item["lum"] < 0.30,
                    f"Dark translated Page {item['p']} is genuinely dark (lum={item['lum']}, mode={item['mode']})",
                )
            for item in theme_report["paperSrc"]:
                check(
                    item["lum"] > 0.85,
                    f"Restored Paper source Page {item['p']} is bright white (lum={item['lum']}, mode={item['mode']})",
                )
            for item in theme_report["paperTrans"]:
                check(
                    item["lum"] > 0.85,
                    f"Restored Paper translated Page {item['p']} is bright white (lum={item['lum']}, mode={item['mode']})",
                )

            # ─────────────────────────────────────────────────────────────
            # SUITE 5: Exhaustive Toolbar, Sidebar, Markup & Reconstruct Buttons
            # ─────────────────────────────────────────────────────────────
            print("\n=== Suite 5: Exhaustive Toolbar / Sidebar / Markup / Reconstruct Buttons ===")
            btn_report = page.evaluate("""async () => {
              const clicked = [];
              const v = window.__PF_VIEW__;
              // Click every visible toolbar button safely
              const buttons = Array.from(document.querySelectorAll('.pf-pdf-toolbar button, .pf-pdf-markup-bar button'));
              for (const b of buttons) {
                const r = b.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) continue;
                const id = b.getAttribute('data-pf-testid') || b.className;
                b.click();
                clicked.push(id);
                await new Promise(r => setTimeout(r, 25));
              }
              // Stress page input edge values
              const pIn = document.querySelector('.pf-pdf-page-input');
              if (pIn) {
                for (const val of ['4', '999', '0', '-5', 'abc', '2']) {
                  pIn.value = val;
                  pIn.dispatchEvent(new Event('change'));
                  await new Promise(r => setTimeout(r, 20));
                }
              }
              // Toggle Reconstruct surface & back to PDF twice
              await v.setSurfaceMode('reconstruct');
              await new Promise(r => setTimeout(r, 150));
              const recMounted = v._reconstructReader.isMounted();
              await v.setSurfaceMode('pdf');
              await new Promise(r => setTimeout(r, 80));
              const backToPdf = v.getSurfaceMode() === 'pdf' && !v._reconstructReader.isMounted();

              return {
                clickedCount: clicked.length,
                recMounted,
                backToPdf,
                finalScale: v.getScale(),
                scaleValid: Number.isFinite(v.getScale()) && v.getScale() >= 0.25 && v.getScale() <= 4.0,
              };
            }""")
            print("  Buttons report:", json.dumps(btn_report))
            check(
                btn_report["clickedCount"] >= 10, f"Exercised {btn_report['clickedCount']} live toolbar/markup buttons"
            )
            check(btn_report["recMounted"] and btn_report["backToPdf"], "PDF <-> Reconstruct surface toggle clean")
            check(btn_report["scaleValid"], f"Final scale valid after button torture ({btn_report['finalScale']})")

            # ─────────────────────────────────────────────────────────────
            # SUITE 6: 60-Step Randomized Chaos Fuzzer
            # ─────────────────────────────────────────────────────────────
            print("\n=== Suite 6: 60-Step Randomized Chaos Fuzzer ===")
            fuzz_report = page.evaluate("""async () => {
              const v = window.__PF_VIEW__;
              const s = document.querySelector('.pf-pdf-scroll');
              let seed = 20261224;
              const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0xffffffff; };
              const themes = ['paper', 'sepia', 'dark'];
              const modes = ['original', 'translated', 'side_by_side'];

              for (let step = 0; step < 60; step++) {
                const op = Math.floor(rand() * 6);
                const sr = s.getBoundingClientRect();
                if (op === 0) {
                  // Ctrl+Wheel burst
                  const dir = rand() > 0.5 ? -100 : 100;
                  s.dispatchEvent(new WheelEvent('wheel', {
                    deltaY: dir, deltaMode: 0, ctrlKey: true,
                    clientX: sr.left + sr.width * (0.2 + rand() * 0.6),
                    clientY: sr.top + sr.height * (0.2 + rand() * 0.6),
                    bubbles: true, cancelable: true,
                  }));
                } else if (op === 1) {
                  s.scrollTop = Math.round(rand() * Math.max(0, s.scrollHeight - s.clientHeight));
                  s.dispatchEvent(new Event('scroll'));
                } else if (op === 2) {
                  v.setReadingTheme(themes[Math.floor(rand() * 3)]);
                } else if (op === 3) {
                  v._liveTrans.setMode(modes[Math.floor(rand() * 3)]);
                } else if (op === 4) {
                  v.setFitWidth(rand() > 0.5);
                } else {
                  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
                }
                await new Promise(r => setTimeout(r, 15));
              }
              await new Promise(r => setTimeout(r, 300));
              const stage = document.querySelector('.pf-pdf-pages-stage');
              return {
                scale: v.getScale(),
                scaleFinite: Number.isFinite(v.getScale()) && v.getScale() >= 0.25 && v.getScale() <= 4.0,
                scrollFinite: Number.isFinite(s.scrollTop) && Number.isFinite(s.scrollLeft),
                leftoverTransform: stage?.style.transform || "",
              };
            }""")
            print("  Fuzzer report:", json.dumps(fuzz_report))
            check(fuzz_report["scaleFinite"] and fuzz_report["scrollFinite"], "Post-fuzz scale & scroll finite")
            check(
                fuzz_report["leftoverTransform"] == "",
                f"Post-fuzz zero leftover transform ({fuzz_report['leftoverTransform']!r})",
            )

            # ─────────────────────────────────────────────────────────────
            # SUITE 7: Pro Reader Features (LRU Cache, 2-Col Focus, Hand-Pan, Pinch)
            # ─────────────────────────────────────────────────────────────
            print("\n=== Suite 7: Pro Reader Features (LRU Tile Cache, 2-Col Focus, Hand-Pan, Trackpad Pinch) ===")
            pro_report = page.evaluate("""async () => {
              const v = window.__PF_VIEW__;
              const s = document.querySelector('.pf-pdf-scroll');
              v.setReadingTheme('paper');
              v._liveTrans.setMode('original');
              v.setFitWidth(true);
              await new Promise(r => setTimeout(r, 220));
              const fitScale = v.getScale();

              // 7a. Smart Two-Column Focus: Alt+DblClick on right column of Page 1
              // 7a-pre. PF-P1-04 + SR-13: Auto-focus on open & pressing 'z' at fit-width defaults to LEFT column
              v._focusPdfSurface();
              const focusedContent = document.activeElement === v.contentEl;
              v.setFitWidth(true);
              await new Promise(r => setTimeout(r, 140));
              v._toggleSmartColumnZoom(1);
              await new Promise(r => setTimeout(r, 200));
              const zLeftColActive = Boolean(v._columnZoomActive);
              const zLeftScrollL = s.scrollLeft;
              v._toggleSmartColumnZoom(1);
              await new Promise(r => setTimeout(r, 160));

              // 7a. Smart 2-Col Focus via Alt+dblclick on right column
              const p1 = document.querySelector('.pf-pdf-page[data-page-number="1"]');
              s.scrollTop = 0;
              s.dispatchEvent(new Event('scroll'));
              await new Promise(r => setTimeout(r, 140));
              const p1Rect = p1.getBoundingClientRect();
              p1.dispatchEvent(new MouseEvent('dblclick', {
                clientX: Math.round(p1Rect.left + p1Rect.width * 0.76),
                clientY: Math.round(p1Rect.top + p1Rect.height * 0.35),
                altKey: true,
                bubbles: true,
                cancelable: true,
              }));
              await new Promise(r => setTimeout(r, 260));
              const colZoomActive = Boolean(v._columnZoomActive);
              const colZoomScale = v.getScale();
              const colZoomScrollLeft = s.scrollLeft;

              // Press 'z' again -> restores Fit-Width
              v._toggleSmartColumnZoom(1);
              await new Promise(r => setTimeout(r, 180));
              const colZoomRestored = !v._columnZoomActive && v.getFitWidth();

              // 7b. LRU Tile Cache Hit at 400% zoom (scroll top -> bottom -> back to top)
              v._setScaleAnchored(4.0, undefined, undefined, false);
              await new Promise(r => setTimeout(r, 320));
              s.scrollTop = p1.offsetTop;
              s.scrollLeft = 0;
              s.dispatchEvent(new Event('scroll'));
              await new Promise(r => setTimeout(r, 420));
              const hitsBefore = v._tileCacheHits || 0;
              // Scroll far down on Page 1 to force a new tile (and cache top tile in LRU)
              s.scrollTop = p1.offsetTop + Math.round(p1.offsetHeight * 0.72);
              s.dispatchEvent(new Event('scroll'));
              await new Promise(r => setTimeout(r, 450));
              // Scroll back up to Page 1 top -> should hit LRU cache!
              s.scrollTop = p1.offsetTop;
              s.dispatchEvent(new Event('scroll'));
              await new Promise(r => setTimeout(r, 450));
              const hitsAfter = v._tileCacheHits || 0;
              const tileCanvas = p1.querySelector('.pf-pdf-hi-tile');
              let tileLum = -1;
              if (tileCanvas && tileCanvas.width > 10 && tileCanvas.height > 10) {
                const d = tileCanvas.getContext('2d').getImageData(
                  Math.floor(tileCanvas.width * 0.5),
                  Math.floor(tileCanvas.height * 0.85),
                  1,
                  1
                ).data;
                tileLum = +((0.2126 * d[0] + 0.7152 * d[1] + 0.0722 * d[2]) / 255).toFixed(3);
              }

              // 7c. Spacebar Hand-Pan + Middle-Mouse Drag at 250% zoom
              v._setScaleAnchored(2.5, undefined, undefined, false);
              await new Promise(r => setTimeout(r, 240));
              s.scrollTop = 320;
              s.scrollLeft = 240;
              const sr = s.getBoundingClientRect();
              const cx = Math.round(sr.left + sr.width * 0.5);
              const cy = Math.round(sr.top + sr.height * 0.5);
              window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true, cancelable: true }));
              const handReady = s.classList.contains('is-hand-ready');
              s.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: cx, clientY: cy, bubbles: true, cancelable: true }));
              window.dispatchEvent(new MouseEvent('mousemove', { clientX: cx - 80, clientY: cy - 60, bubbles: true }));
              window.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: cx - 80, clientY: cy - 60, bubbles: true }));
              window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space', key: ' ', bubbles: true }));
              const spacePanDX = s.scrollLeft - 240;
              const spacePanDY = s.scrollTop - 320;
              const handCleared = !s.classList.contains('is-hand-ready') && !s.classList.contains('is-hand-panning');

              // Middle-mouse drag back
              const preMidX = s.scrollLeft;
              const preMidY = s.scrollTop;
              s.dispatchEvent(new MouseEvent('mousedown', { button: 1, clientX: cx, clientY: cy, bubbles: true, cancelable: true }));
              window.dispatchEvent(new MouseEvent('mousemove', { clientX: cx + 50, clientY: cy + 40, bubbles: true }));
              window.dispatchEvent(new MouseEvent('mouseup', { button: 1, clientX: cx + 50, clientY: cy + 40, bubbles: true }));
              const midPanDX = s.scrollLeft - preMidX;
              const midPanDY = s.scrollTop - preMidY;

              // 7d. Smooth fractional trackpad pinch (8 tiny deltaY=-5 ticks)
              v._setScaleAnchored(1.2, undefined, undefined, false);
              await new Promise(r => setTimeout(r, 180));
              const prePinch = v.getScale();
              for (let i = 0; i < 8; i++) {
                s.dispatchEvent(new WheelEvent('wheel', {
                  deltaY: -5, deltaMode: 0, ctrlKey: true,
                  clientX: cx, clientY: cy, bubbles: true, cancelable: true,
                }));
                await new Promise(r => setTimeout(r, 12));
              }
              await new Promise(r => setTimeout(r, 300));
              const postPinch = v.getScale();

              // 7e. PF-P1-06 + PF-P1-07: translated -> side_by_side clears left overlays & SBS scroll updates page counter
              v._liveTrans.setMode('translated');
              await new Promise(r => setTimeout(r, 200));
              v._liveTrans.setMode('side_by_side');
              await new Promise(r => setTimeout(r, 260));
              const leftoverLeftTransCanvases = Array.from(
                document.querySelectorAll('.pf-pdf-scroll .pf-trans-pdf-canvas')
              ).filter(el => getComputedStyle(el).display !== 'none').length;
              const sbsSc = document.querySelector('.pf-trans-sbs-scroll');
              let sbsPageInputAfterScroll = '1';
              if (sbsSc) {
                sbsSc.scrollTop = Math.round((sbsSc.scrollHeight - sbsSc.clientHeight) * 0.72);
                sbsSc.dispatchEvent(new Event('scroll'));
                await new Promise(r => setTimeout(r, 160));
                sbsPageInputAfterScroll = v._pageInputEl?.value || '1';
              }
              v._liveTrans.setMode('original');
              await new Promise(r => setTimeout(r, 120));

              return {
                focusedContent,
                zLeftColActive,
                zLeftScrollL: Math.round(zLeftScrollL),
                leftoverLeftTransCanvases,
                sbsPageInputAfterScroll,
                fitScale: +fitScale.toFixed(3),
                colZoomActive,
                colZoomScale: +colZoomScale.toFixed(3),
                colZoomScrollLeft: Math.round(colZoomScrollLeft),
                colZoomRestored,
                lruHitsDelta: hitsAfter - hitsBefore,
                tileLum,
                handReady,
                spacePanDX: Math.round(spacePanDX),
                spacePanDY: Math.round(spacePanDY),
                handCleared,
                midPanDX: Math.round(midPanDX),
                midPanDY: Math.round(midPanDY),
                prePinch: +prePinch.toFixed(3),
                postPinch: +postPinch.toFixed(3),
              };
            }""")
            print("  Pro Reader report:", json.dumps(pro_report))
            check(
                pro_report["focusedContent"] and pro_report["zLeftColActive"] and pro_report["zLeftScrollL"] <= 40,
                f"Auto-focus works & 'z' at fit-width defaults to LEFT col (focused={pro_report['focusedContent']}, zLeftL={pro_report['zLeftScrollL']})",
            )
            check(
                pro_report["leftoverLeftTransCanvases"] == 0 and int(pro_report["sbsPageInputAfterScroll"]) >= 3,
                f"translated->side_by_side clears left overlays & SBS scroll updates page counter (leftover={pro_report['leftoverLeftTransCanvases']}, page={pro_report['sbsPageInputAfterScroll']})",
            )
            check(
                pro_report["colZoomActive"]
                and pro_report["colZoomScale"] > pro_report["fitScale"] * 1.35
                and pro_report["colZoomScrollLeft"] > 50,
                f"Smart 2-Col Focus zooms right column cleanly (fit={pro_report['fitScale']}, col={pro_report['colZoomScale']}, scrollL={pro_report['colZoomScrollLeft']})",
            )
            check(pro_report["colZoomRestored"], "Smart 2-Col toggle restores Fit-Width")
            check(
                pro_report["lruHitsDelta"] >= 1 and pro_report["tileLum"] >= 0.85,
                f"LRU tile bitmap cache hit on revisit with crisp white tile (hits=+{pro_report['lruHitsDelta']}, lum={pro_report['tileLum']})",
            )
            check(
                pro_report["handReady"]
                and pro_report["handCleared"]
                and pro_report["spacePanDX"] >= 50
                and pro_report["spacePanDY"] >= 40,
                f"Spacebar Hand-Pan works cleanly (dX={pro_report['spacePanDX']}, dY={pro_report['spacePanDY']})",
            )
            check(
                pro_report["midPanDX"] <= -30 and pro_report["midPanDY"] <= -25,
                f"Middle-Mouse Hand-Pan works cleanly (dX={pro_report['midPanDX']}, dY={pro_report['midPanDY']})",
            )
            check(
                pro_report["postPinch"] > pro_report["prePinch"] * 1.15
                and pro_report["postPinch"] < pro_report["prePinch"] * 1.6,
                f"Fractional trackpad pinch scales smoothly ({pro_report['prePinch']} -> {pro_report['postPinch']})",
            )
            check(
                len(console_errors) == 0, f"Zero console/page errors across all 7 chaos suites (got {console_errors})"
            )

            browser.close()

    print("\n============================================================")
    if failures:
        print(f"CHAOS SUITE FOUND {len(failures)} REAL BUG(S):")
        for f in failures:
            print(f"  - {f}")
        return 1
    print("ALL 7 BRUTAL PDF EDITOR CHAOS SUITES PASSED 100%!")
    return 0


if __name__ == "__main__":
    sys.exit(run_chaos())
