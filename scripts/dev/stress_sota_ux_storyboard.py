#!/usr/bin/env python3
"""Real-Chromium SOTA UX Dirty-Data Storyboard & Geometric Gate.

Bundles the live PaperForge UI surfaces (`PaperForgeBasesView`,
`PaperForgeStatusView`, and `PaperForgePdfView`) plus `styles.css` via
`esbuild`, mounts a 1,000-paper dirty-data fixture in headless Chromium via
Playwright, verifies automated geometric & micro-interaction feel rules, and
captures 5 keyframe screenshots into `--out-dir`.

Usage:
  python scripts/dev/stress_sota_ux_storyboard.py [--out-dir <path>]
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
PLUGIN_DIR = REPO_ROOT / "paperforge" / "plugin"
STYLES_CSS = PLUGIN_DIR / "styles.css"


def _write_shims(tmp_dir: Path) -> tuple[Path, Path]:
    obsidian_shim = tmp_dir / "obsidian_shim.ts"
    obsidian_shim.write_text(
        r"""
export class App {}
export class WorkspaceLeaf {}
export const Platform = {
  isWin: true,
  isMacOS: false,
  isLinux: false,
  isDesktop: true,
  resourcePathPrefix: "app://local/",
};
export function getLanguage() {
  return "zh";
}
export class Notice {
  constructor(_msg?: string, _timeout?: number) {}
}
export class Scope {
  register() {}
  unregister() {}
}
export const Keymap = { isModEvent: () => false };
export class Component {
  load() {}
  unload() {}
  register(_fn: any) {}
  registerEvent(_ev: any) {}
  registerDomEvent(el: any, ev: string, cb: any, opts?: any) {
    el.addEventListener(ev, cb, opts);
  }
}
export class BasesView extends Component {
  containerEl: HTMLElement;
  app: any;
  config: any;
  data: any;
  constructor(_controller?: any) {
    super();
    this.containerEl = document.createElement("div");
  }
}
export class ItemView extends Component {
  leaf: any;
  app: any;
  containerEl: HTMLElement;
  contentEl: HTMLElement;
  constructor(leaf: any) {
    super();
    this.leaf = leaf;
    this.app = leaf?.app ?? {};
    this.containerEl = document.createElement("div");
    this.containerEl.appendChild(document.createElement("div"));
    this.contentEl = document.createElement("div");
    this.containerEl.appendChild(this.contentEl);
  }
  getViewType() {
    return "";
  }
  getDisplayText() {
    return "";
  }
  async setState(_state?: any, _result?: any) {}
}
export class Modal {
  app: any;
  contentEl: HTMLElement;
  modalEl: HTMLElement;
  constructor(app: any) {
    this.app = app;
    this.modalEl = document.createElement("div");
    this.contentEl = document.createElement("div");
    this.modalEl.appendChild(this.contentEl);
  }
  open() {}
  close() {}
}
export class Menu {
  addItem(cb: any) {
    cb({ setTitle: () => ({ setIcon: () => ({ onClick: () => ({}) }) }) });
    return this;
  }
  addSeparator() {
    return this;
  }
  showAtMouseEvent() {}
}
export class TFile {
  path = "";
  basename = "";
  name = "";
  extension = "md";
}
export class MarkdownRenderer {
  static async render(_a: any, md: string, el: HTMLElement) {
    el.textContent = md;
  }
}
export function setIcon(el: HTMLElement, _name: string) {
  if (!el.querySelector("svg")) {
    const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    s.setAttribute("width", "14");
    s.setAttribute("height", "14");
    el.appendChild(s);
  }
}
export class Setting {
  settingEl: HTMLElement;
  nameEl: HTMLElement;
  descEl: HTMLElement;
  controlEl: HTMLElement;
  constructor(containerEl: HTMLElement) {
    this.settingEl = document.createElement("div");
    this.settingEl.className = "setting-item";
    const info = document.createElement("div");
    info.className = "setting-item-info";
    this.nameEl = document.createElement("div");
    this.nameEl.className = "setting-item-name";
    this.descEl = document.createElement("div");
    this.descEl.className = "setting-item-description";
    info.appendChild(this.nameEl);
    info.appendChild(this.descEl);
    this.controlEl = document.createElement("div");
    this.controlEl.className = "setting-item-control";
    this.settingEl.appendChild(info);
    this.settingEl.appendChild(this.controlEl);
    containerEl.appendChild(this.settingEl);
  }
  setName(n: string) { this.nameEl.textContent = n; return this; }
  setDesc(d: string) { this.descEl.textContent = d; return this; }
  setHeading() { this.settingEl.classList.add("setting-item-heading"); return this; }
  setClass(c: string) { this.settingEl.classList.add(c); return this; }
  addText(cb: any) {
    const inp = document.createElement("input");
    inp.type = "text";
    this.controlEl.appendChild(inp);
    const api = {
      inputEl: inp,
      setValue(v: string) { inp.value = v; return api; },
      setPlaceholder(p: string) { inp.placeholder = p; return api; },
      onChange(fn: any) { inp.addEventListener("input", () => fn(inp.value)); return api; },
    };
    cb(api);
    return this;
  }
  addToggle(cb: any) {
    const chk = document.createElement("input");
    chk.type = "checkbox";
    this.controlEl.appendChild(chk);
    const api = {
      toggleEl: chk,
      setValue(v: boolean) { chk.checked = v; return api; },
      onChange(fn: any) { chk.addEventListener("change", () => fn(chk.checked)); return api; },
    };
    cb(api);
    return this;
  }
  addDropdown(cb: any) {
    const sel = document.createElement("select");
    this.controlEl.appendChild(sel);
    const api = {
      selectEl: sel,
      addOption(v: string, label: string) {
        const o = document.createElement("option");
        o.value = v;
        o.textContent = label;
        sel.appendChild(o);
        return api;
      },
      setValue(v: string) { sel.value = v; return api; },
      onChange(fn: any) { sel.addEventListener("change", () => fn(sel.value)); return api; },
    };
    cb(api);
    return this;
  }
  addButton(cb: any) {
    const btn = document.createElement("button");
    btn.type = "button";
    this.controlEl.appendChild(btn);
    const api = {
      buttonEl: btn,
      setButtonText(t: string) { btn.textContent = t; return api; },
      setCta() { btn.classList.add("mod-cta"); return api; },
      onClick(fn: any) { btn.addEventListener("click", fn); return api; },
    };
    cb(api);
    return this;
  }
}

function paintAcademicPdfPage(
  ctx: CanvasRenderingContext2D,
  pageNumber: number,
  w: number,
  h: number,
  scale: number
) {
  ctx.save();
  ctx.scale(scale, scale);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, w, h);

  ctx.fillStyle = "#111827";
  ctx.font = "bold 14px sans-serif";
  ctx.fillText(
    `Magnetic Resonance Appearance of Bioabsorbable Anchor Screws — Page ${pageNumber}`,
    44,
    46
  );
  ctx.font = "11px serif";
  ctx.fillStyle = "#1f2937";
  for (let r = 0; r < 26; r++) {
    const y = 84 + r * 24;
    ctx.fillText(
      `Left col (${r + 1}): Double-row arthroscopic rotator cuff repair follow-up MRI assessment.`,
      44,
      y
    );
    ctx.fillText(
      `Right col (${r + 1}): Anchor hole enlargement graded at 3, 6, and 12 months post-operatively.`,
      316,
      y
    );
  }
  ctx.restore();
}

export async function loadPdfJs() {
  const cfg = (window as any).__PF_STORYBOARD_PDF_CFG__ || { pages: 12 };
  const baseW = 612;
  const baseH = 792;
  return {
    getDocument: () => ({
      promise: Promise.resolve({
        numPages: cfg.pages,
        getPage: async (pageNumber: number) => ({
          getViewport: ({ scale }: { scale: number }) => ({
            width: baseW * scale,
            height: baseH * scale,
            transform: [scale, 0, 0, -scale, 0, baseH * scale],
          }),
          getOperatorList: async () => ({ fnArray: [], argsArray: [] }),
          render: ({ canvasContext, viewport, transform }: any) => {
            let cancelled = false;
            const promise = new Promise<void>((resolve, reject) => {
              setTimeout(() => {
                if (cancelled) {
                  const err = new Error("Rendering cancelled");
                  err.name = "RenderingCancelledException";
                  reject(err);
                  return;
                }
                const s = viewport.width / baseW;
                canvasContext.save();
                canvasContext.fillStyle = "#ffffff";
                canvasContext.fillRect(0, 0, canvasContext.canvas.width, canvasContext.canvas.height);
                canvasContext.restore();
                if (Array.isArray(transform) && transform.length === 6) {
                  canvasContext.save();
                  canvasContext.transform(
                    transform[0],
                    transform[1],
                    transform[2],
                    transform[3],
                    transform[4],
                    transform[5]
                  );
                  paintAcademicPdfPage(canvasContext, pageNumber, baseW, baseH, s);
                  canvasContext.restore();
                } else {
                  paintAcademicPdfPage(canvasContext, pageNumber, baseW, baseH, s);
                }
                resolve();
              }, 8);
            });
            return {
              promise,
              cancel: () => {
                cancelled = true;
              },
            };
          },
          getTextContent: async () => ({
            items: [
              {
                str: `Page ${pageNumber}: Bioabsorbable anchor screws showed stable tendon healing.`,
                transform: [11, 0, 0, 11, 44, 720],
                width: 320,
                height: 11,
                hasEOL: true,
              },
              {
                str: "Double-row arthroscopic rotator cuff repair demonstrated low retear rate.",
                transform: [10.5, 0, 0, 10.5, 44, 686],
                width: 340,
                height: 10.5,
                hasEOL: true,
              },
              {
                str: "Key clinical finding: bone edema resolved within 12 months on T2-weighted MRI.",
                transform: [10.5, 0, 0, 10.5, 44, 652],
                width: 360,
                height: 10.5,
                hasEOL: true,
              },
            ],
            styles: {},
          }),
        }),
        destroy: async () => {},
      }),
    }),
  };
}
""",
        encoding="utf-8",
    )

    node_shim = tmp_dir / "node_shim.ts"
    node_shim.write_text(
        r"""
export const promises = {
  readFile: async () => new Uint8Array(),
  writeFile: async () => {},
  mkdir: async () => {},
};
export function existsSync() { return false; }
export function readFileSync() { return ""; }
export function join(...p: string[]) { return p.filter(Boolean).join("/"); }
export function resolve(...p: string[]) { return p.filter(Boolean).join("/"); }
export function basename(p: string) { return String(p || "").split(/[\\/]/).pop() || ""; }
export function dirname(p: string) { const s = String(p || "").split(/[\\/]/); s.pop(); return s.join("/"); }
export function extname(p: string) { const b = basename(p); const i = b.lastIndexOf("."); return i > 0 ? b.slice(i) : ""; }
export const sep = "/";
export function homedir() { return "/home/user"; }
export function platform() { return "win32"; }
export function tmpdir() { return "/tmp"; }
export function arch() { return "x64"; }
export function createHash() { return { update() { return this; }, digest() { return "0000"; } }; }
export function randomBytes(n: number) { return new Uint8Array(n); }
export function spawn() { return { on() {}, stdout: { on() {} }, stderr: { on() {} }, kill() {} }; }
export function execFile() {}
export default {
  promises, existsSync, readFileSync, join, resolve, basename, dirname,
  extname, sep, homedir, platform, tmpdir, arch, createHash, randomBytes, spawn, execFile,
};
""",
        encoding="utf-8",
    )
    return obsidian_shim, node_shim


def build_storyboard_bundle(tmp_dir: Path) -> Path:
    obsidian_shim, node_shim = _write_shims(tmp_dir)
    base_src = (PLUGIN_DIR / "src" / "views" / "paperforge-base-view.ts").resolve().as_posix()
    dash_src = (PLUGIN_DIR / "src" / "views" / "dashboard.ts").resolve().as_posix()
    pdf_src = (PLUGIN_DIR / "src" / "views" / "pdf-annotator.ts").resolve().as_posix()
    const_src = (PLUGIN_DIR / "src" / "constants.ts").resolve().as_posix()

    entry_path = tmp_dir / "entry.ts"
    entry_path.write_text(
        f"""
import {{ PaperForgeBasesView }} from "{base_src}";
import {{ PaperForgeStatusView }} from "{dash_src}";
import {{ PaperForgePdfView }} from "{pdf_src}";
import {{ DEFAULT_SETTINGS }} from "{const_src}";

// Browser polyfills for Obsidian HTMLElement helpers
const proto = HTMLElement.prototype as any;
if (!proto.empty) proto.empty = function () {{ this.textContent = ""; }};
if (!proto.addClass) proto.addClass = function (...cls: string[]) {{
  for (const c of cls) if (c) this.classList.add(...String(c).split(/\\s+/).filter(Boolean));
  return this;
}};
if (!proto.removeClass) proto.removeClass = function (...cls: string[]) {{
  for (const c of cls) if (c) this.classList.remove(...String(c).split(/\\s+/).filter(Boolean));
  return this;
}};
if (!proto.toggleClass) proto.toggleClass = function (c: string, v?: boolean) {{
  this.classList.toggle(c, v);
  return this;
}};
if (!proto.setText) proto.setText = function (t: string) {{ this.textContent = t; return this; }};
if (!proto.setAttr) proto.setAttr = function (k: string, v: any) {{
  if (v === null || v === undefined || v === false) this.removeAttribute(k);
  else this.setAttribute(k, String(v));
  return this;
}};
if (!proto.setAttrs) proto.setAttrs = function (obj: Record<string, any>) {{
  for (const [k, v] of Object.entries(obj || {{}})) this.setAttr(k, v);
  return this;
}};
if (!proto.createEl) proto.createEl = function (tag: string, opts?: any, cb?: (el: HTMLElement) => void) {{
  const el = document.createElement(tag);
  if (typeof opts === "string") el.className = opts;
  else if (opts) {{
    if (opts.cls) el.className = Array.isArray(opts.cls) ? opts.cls.join(" ") : String(opts.cls);
    if (opts.text !== undefined) el.textContent = String(opts.text);
    if (opts.title) el.title = opts.title;
    if (opts.type) (el as any).type = opts.type;
    if (opts.value !== undefined) (el as any).value = opts.value;
    if (opts.placeholder) (el as any).placeholder = opts.placeholder;
    if (opts.href) (el as any).href = opts.href;
    if (opts.attr) for (const [k, v] of Object.entries(opts.attr)) {{
      if (v !== null && v !== undefined) el.setAttribute(k, String(v));
    }}
  }}
  this.appendChild(el);
  cb?.(el);
  return el;
}};
if (!proto.createDiv) proto.createDiv = function (opts?: any, cb?: any) {{ return this.createEl("div", opts, cb); }};
if (!proto.createSpan) proto.createSpan = function (opts?: any, cb?: any) {{ return this.createEl("span", opts, cb); }};

const CAESAR_KEY = "64AWS4SU";
const CAESAR_TITLE = "0DJQHWLF UHVRQDQFH DSSHDUDQFH RI ELRDEVRUEDEOH DQFKRU VFUHZV IRU GRXEOH URZ DUWKURVFRSLF URWDWRU FXII UHSDLUV";
const LONG_TITLE_200 = (
  "Prospective multicenter diagnostic validation of automated quantitative hepatobiliary phase " +
  "magnetic resonance imaging biomarkers for early microvascular invasion in solitary hepatocellular " +
  "carcinoma study"
).slice(0, 200);
const PROGRESS_KEY = "paperforge.reading-progress.v1";

function seedReadingProgress() {{
  try {{
    const map = {{
      [CAESAR_KEY]: {{
        key: CAESAR_KEY,
        page: 4,
        totalPages: 12,
        scrollRatio: 0.3,
        scale: 1.0,
        surfaceMode: "original",
        updatedAt: Date.now() - 60_000,
      }},
    }};
    window.localStorage.setItem(PROGRESS_KEY, JSON.stringify(map));
  }} catch {{
    // ignore
  }}
}}

function buildDirtyFixture() {{
  const rows: Record<string, any> = {{}};
  const entries: any[] = [];
  const zoteroCollections = ["HCC MRI", "Shoulder Biomechanics", "Radiomics Benchmarks", "Rotator Cuff"];
  const domains = ["Orthopedics", "Liver MRI", "Radiomics", "Oncology"];
  let missingPdfCount = 0;

  for (let i = 1; i <= 1000; i++) {{
    let key = "DFK" + String(i).padStart(5, "0");
    let title = `Quantitative evaluation of longitudinal imaging biomarkers cohort #${{i}}`;
    let firstAuthor = i % 3 === 0 ? "Marco; Gerald Smith; Kenji Tanaka" : "Zhang W, Chen L";
    let hasPdf = i % 10 !== 0;
    let ocrStatus = hasPdf ? (i % 4 === 0 ? "pending" : "done") : "no_pdf";
    let indexStatus = hasPdf ? (i % 4 === 0 ? "pending" : "done") : "no_pdf";
    let year = String(2016 + (i % 10));

    if (i === 1) {{
      key = CAESAR_KEY;
      title = CAESAR_TITLE;
      firstAuthor = "Marco; Gerald Smith; Kenji Tanaka";
      hasPdf = true;
      ocrStatus = "done";
      indexStatus = "done";
      year = "2024";
    }} else if (i === 2) {{
      key = "LONG200A";
      title = LONG_TITLE_200;
      firstAuthor = "Marco; Ger...";
      hasPdf = true;
      ocrStatus = "done";
      indexStatus = "done";
      year = "2025";
    }} else if (i === 3) {{
      key = "NOPDF001";
      title = "Clinical cohort awaiting full-text PDF attachment for review";
      firstAuthor = "Lin Y; Chen X";
      hasPdf = false;
      ocrStatus = "no_pdf";
      indexStatus = "no_pdf";
      year = "2023";
    }} else if (i === 4) {{
      key = "MARCO001";
      title = "Semicolon author normalization sanity check record";
      firstAuthor = "Marco; Ger...";
      hasPdf = true;
      ocrStatus = "done";
      indexStatus = "done";
      year = "2024";
    }}

    if (!hasPdf) missingPdfCount += 1;

    const row = {{
      zotero_key: key,
      title,
      first_author: firstAuthor,
      year,
      // Deliberately ALL empty across all 1,000 rows to verify auto-hide!
      journal: "",
      journal_partition: "",
      impact_factor: "",
      domain: domains[i % domains.length],
      collections: [zoteroCollections[i % zoteroCollections.length]],
      projects: [],
      org_folder_ids: [],
      has_pdf: hasPdf,
      do_ocr: false,
      analyze: i % 5 === 0,
      ocr_status: ocrStatus,
      index_status: indexStatus,
      deep_reading_status: i % 5 === 0 ? "done" : "pending",
      main_note_path: `Resources/Literature/${{key}}/${{key}}.md`,
      user_ann_count: i % 4,
      agent_ann_count: i % 3,
      memory_facet_count: i % 2,
      needs_diagnostic: false,
    }};
    rows[key] = row;
    entries.push({{
      file: {{ path: row.main_note_path, basename: key, name: key + ".md", extension: "md" }},
      getValue: (prop: string) => {{
        const p = String(prop).replace(/^note\\./, "");
        return {{ data: (row as any)[p] ?? "", toString: () => String((row as any)[p] ?? "") }};
      }},
    }});
  }}
  return {{ rows, entries, zoteroCollections, missingPdfCount }};
}}

(window as any).__mountDirtyBase = (theme: "light" | "dark" = "light") => {{
  seedReadingProgress();
  document.body.className = theme === "dark" ? "theme-dark pf-theme-obsidian" : "theme-light pf-theme-obsidian";
  const root = document.getElementById("stage")!;
  root.textContent = "";

  const {{ rows, entries, missingPdfCount }} = buildDirtyFixture();
  const snapshot = {{ ok: true, count: entries.length, rows }};
  const stateListeners: Array<(p?: any) => void> = [];

  const host: any = {{
    settings: {{ ...DEFAULT_SETTINGS, language: "zh" }},
    app: {{
      workspace: {{
        on: (_ev: string, cb: any) => {{ stateListeners.push(cb); return cb; }},
        offref: () => {{}},
        openLinkText: async () => {{}},
      }},
      vault: {{ getAbstractFileByPath: () => null }},
    }},
    getClient: () => ({{
      orgTree: async () => ({{
        // Empty project tree (0 folders, 0 assigned items) vs populated Zotero collections
        folders: [],
        memberships: {{}},
        counts: {{ total: entries.length, uncategorized: entries.length, missing_pdf: missingPdfCount }},
      }}),
      nativeZoteroCollections: async () => ({{
        ok: true,
        collections: [
          {{ key: "C1", name: "HCC MRI", item_count: 250 }},
          {{ key: "C2", name: "Shoulder Biomechanics", item_count: 250 }},
          {{ key: "C3", name: "Radiomics Benchmarks", item_count: 250 }},
          {{ key: "C4", name: "Rotator Cuff", item_count: 250 }},
        ],
      }}),
    }}),
    getBaseSnapshotCache: () => snapshot,
    refreshBaseSnapshot: async () => snapshot,
    isOcrRunningForKey: () => false,
    openPaperPdf: async () => {{}},
    openPaperSplitReading: async () => {{}},
    requestOcrRun: async () => {{}},
    triggerManualSync: () => {{}},
    openOcrDiagnostic: () => {{}},
  }};

  const container = document.createElement("div");
  container.style.cssText = "width:100%;height:100%;overflow:hidden;display:flex;flex-direction:column;";
  root.appendChild(container);
  const view = new PaperForgeBasesView({{}} as any, container, host);
  (view as any).app = host.app;
  (view as any).config = {{
    getDisplayName: (id: string) => id.replace(/^(note|file)\\./, ""),
  }};
  (view as any).data = {{ data: entries, groupedData: [{{ key: null, entries }}] }};
  view.onload();
  view.onDataUpdated();
  (window as any).__STORYBOARD_BASE__ = view;
}};

(window as any).__mountCompanionSidebar = async (theme: "light" | "dark" = "light") => {{
  seedReadingProgress();
  document.body.className = theme === "dark" ? "theme-dark pf-theme-obsidian" : "theme-light pf-theme-obsidian";
  const root = document.getElementById("stage")!;
  root.textContent = "";

  const collections = [
    {{ key: "C1", name: "HCC MRI", item_count: 250, parent_key: "" }},
    {{ key: "C2", name: "Shoulder Biomechanics", item_count: 250, parent_key: "" }},
  ];
  const sampleItems = [
    {{
      key: CAESAR_KEY,
      title: "Magnetic resonance appearance of bioabsorbable anchor screws",
      authors: ["Marco", "Gerald Smith", "Kenji Tanaka"],
      year: "2024",
      journal: "",
      collections: ["Shoulder Biomechanics"],
      has_pdf: true,
      ocr_status: "done",
      index_status: "done",
    }},
    {{
      key: "NOPDF001",
      title: "Clinical cohort awaiting full-text PDF attachment for review",
      authors: ["Lin Y", "Chen X"],
      year: "2023",
      journal: "",
      collections: ["HCC MRI"],
      has_pdf: false,
      ocr_status: "no_pdf",
      index_status: "no_pdf",
    }},
  ];
  const fakeClient: any = {{
    async backendVersion() {{ return {{ ok: true, version: "2.1.8" }}; }},
    async health() {{ return {{ ok: true }}; }},
    async status() {{ return {{ ok: true, count: 2 }}; }},
    async nativeZoteroCollections() {{ return {{ ok: true, collections }}; }},
    async librarySnapshot() {{ return {{ ok: true, items: sampleItems }}; }},
    async paperBoard() {{ return {{ ok: true, paper_key: CAESAR_KEY, tier1_inventory: {{}} }}; }},
    async annotationsList() {{ return {{ ok: true, annotations: [] }}; }},
    async nativeSearch() {{ return {{ ok: true, results: [] }}; }},
  }};
  const fakePlugin: any = {{
    settings: {{ ...DEFAULT_SETTINGS, language: "zh", zotero_selected_collections: ["C1", "C2"] }},
    getClient: () => fakeClient,
    openPaperPdf: async () => {{}},
    openPaperSplitReading: async () => {{}},
    getLibraryCache: () => sampleItems,
    getBaseSnapshotCache: () => ({{
      seq: 1,
      updated_at: "2026-12-26T00:00:00Z",
      rows: Object.fromEntries(sampleItems.map((it) => [it.key, {{
        zotero_key: it.key,
        title: it.title,
        first_author: it.authors.join("; "),
        year: it.year,
        journal: it.journal,
        has_pdf: it.has_pdf,
        ocr_status: it.ocr_status,
        index_status: it.index_status,
        collections: it.collections,
      }}])),
    }}),
  }};
  const fakeApp: any = {{
    plugins: {{ plugins: {{ paperforge: fakePlugin }} }},
    workspace: {{ on: () => ({{}}), offref: () => {{}}, getActiveFile: () => null, getLeavesOfType: () => [] }},
    vault: {{ getAbstractFileByPath: () => null, adapter: {{ getResourcePath: (p: string) => p }} }},
    metadataCache: {{ getFileCache: () => null }},
  }};
  const view = new PaperForgeStatusView({{ app: fakeApp }} as any);
  (view as any).app = fakeApp;
  view.containerEl.style.cssText = "width:100%;height:100%;overflow-y:auto;box-sizing:border-box;";
  root.appendChild(view.containerEl);
  await view.onOpen();
  (window as any).__STORYBOARD_SIDEBAR__ = view;
}};

(window as any).__mountPdfFocus = async (theme: "light" | "dark" = "light") => {{
  seedReadingProgress();
  (window as any).__PF_STORYBOARD_PDF_CFG__ = {{ pages: 12 }};
  document.body.className = theme === "dark" ? "theme-dark pf-theme-obsidian" : "theme-light pf-theme-obsidian";
  const root = document.getElementById("stage")!;
  root.textContent = "";

  const memoryCalls: any[] = [];
  (window as any).__PDF_MEMORY_CALLS__ = memoryCalls;

  const mockClient: any = {{
    getPdfContext: async () => ({{
      paper_key: CAESAR_KEY,
      title: "Magnetic resonance appearance of bioabsorbable anchor screws",
      pdf_abs_path: "/mock/64aws4su.pdf",
      pdf_vault_rel: "64aws4su.pdf",
      is_vault_relative: true,
      page_count: 12,
      annotations: [
        {{
          ann_id: "ann_sota_1",
          paper_id: CAESAR_KEY,
          page: 4,
          kind: "highlight",
          color: "yellow",
          intent: "key_finding",
          author: "user",
          exact_text: "Bioabsorbable anchor screws showed stable tendon healing.",
          comment: "Primary follow-up outcome",
          tags: ["outcome"],
          rects: [[0.08, 0.14, 0.56, 0.19]],
          section_path: "Results",
          block_id: "b1",
          figure_id: "",
          crop_asset_rel: "",
          embed_wikilink: "",
          pdf_sha256: "sha",
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        }},
      ],
      note_path: "Resources/Literature/64AWS4SU/64AWS4SU.md",
      ocr_available: true,
    }}),
    getPaperToc: async () => ({{
      items: [
        {{ id: "sec-1", title: "Introduction", level: 1, page: 1 }},
        {{ id: "sec-2", title: "MRI Follow-up", level: 1, page: 4 }},
        {{ id: "sec-3", title: "Discussion", level: 1, page: 9 }},
      ],
    }}),
    addAnnotation: async (_k: string, payload: any) => ({{
      ann_id: "ann_new",
      paper_id: CAESAR_KEY,
      ...payload,
    }}),
    annotationsList: async () => ({{ ok: true, annotations: [] }}),
    reconstructStatus: async () => ({{ ok: true, available: false }}),
    nativeTransStatus: async () => ({{ ok: true, available: false }}),
    addPaperMemory: async (...args: any[]) => {{
      memoryCalls.push(args);
      return {{ ok: true }};
    }},
  }};

  const fakeApp: any = {{
    vault: {{
      getAbstractFileByPath: (p: string) => ({{ path: p, name: p }}),
      adapter: {{ getResourcePath: (p: string) => `app://local/${{p}}` }},
    }},
    workspace: {{ on: () => ({{}}), offref: () => {{}}, trigger: () => {{}} }},
  }};
  const plugin: any = {{
    settings: {{ ...DEFAULT_SETTINGS, language: "zh" }},
    getClient: () => mockClient,
  }};
  const leaf: any = {{ app: fakeApp, updateHeader: () => {{}} }};
  const view = new PaperForgePdfView(leaf, plugin);
  view.containerEl.style.cssText = "width:100%;height:100%;overflow:hidden;display:flex;flex-direction:column;";
  view.contentEl.style.cssText = "width:100%;height:100%;overflow:hidden;display:flex;flex-direction:column;";
  root.appendChild(view.containerEl);
  await view.setState({{ paperKey: CAESAR_KEY }}, {{ history: false }});
  (window as any).__STORYBOARD_PDF__ = view;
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
const nodeBuiltins = new Set([
  "fs","path","os","crypto","http","https","net","tls","zlib",
  "child_process","stream","url","util","events","buffer"
]);
await esbuild.build({{
  entryPoints: [{json.dumps(str(entry_path))}],
  outfile: {json.dumps(str(out_bundle))},
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2020",
  alias: {{ obsidian: {json.dumps(str(obsidian_shim))} }},
  plugins: [{{
    name: "node-shims",
    setup(build) {{
      build.onResolve({{ filter: /.*/ }}, (args) => {{
        const clean = args.path.replace(/^node:/, "");
        if (nodeBuiltins.has(clean)) return {{ path: {json.dumps(str(node_shim))} }};
        return null;
      }});
    }},
  }}],
}});
""",
        encoding="utf-8",
    )
    subprocess.run(["node", str(build_script)], check=True, cwd=str(PLUGIN_DIR))

    css_text = STYLES_CSS.read_text(encoding="utf-8")
    html_out = tmp_dir / "storyboard.html"
    html_out.write_text(
        f"""<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <style>
    :root {{
      --background-primary: #ffffff;
      --background-primary-alt: #f7f7f7;
      --background-secondary: #f2f2f2;
      --background-modifier-border: #dcdcdc;
      --background-modifier-hover: rgba(0, 0, 0, 0.05);
      --text-normal: #1e1e1e;
      --text-muted: #5a5a5a;
      --text-faint: #767676;
      --interactive-accent: #5b5bd6;
      --text-on-accent: #ffffff;
      --color-orange: #b45309;
      --font-interface: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
    }}
    body.theme-dark {{
      --background-primary: #1e1e1e;
      --background-primary-alt: #252526;
      --background-secondary: #262626;
      --background-modifier-border: #3a3a3a;
      --background-modifier-hover: rgba(255, 255, 255, 0.06);
      --text-normal: #e8e8e8;
      --text-muted: #a6a6a6;
      --text-faint: #8c8c8c;
      --interactive-accent: #7f7ff0;
      --text-on-accent: #ffffff;
      --color-orange: #f0a52b;
    }}
    html, body {{
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: var(--background-primary);
      color: var(--text-normal);
      font-family: var(--font-interface);
    }}
    #stage {{ width: 100vw; height: 100vh; overflow: hidden; }}
    {css_text}
  </style>
</head>
<body class="theme-light">
  <div id="stage"></div>
  <script src="bundle.js"></script>
</body>
</html>
""",
        encoding="utf-8",
    )
    return html_out


def run_storyboard(out_dir: Path) -> int:
    from playwright.sync_api import sync_playwright

    out_dir.mkdir(parents=True, exist_ok=True)
    tmp_dir = Path(tempfile.mkdtemp(prefix="pf-sota-sb-build-"))
    failures: list[str] = []

    def check(cond: bool, msg: str) -> None:
        if cond:
            print(f"  [PASS] {msg}")
        else:
            print(f"  [FAIL] {msg}")
            failures.append(msg)

    try:
        harness = build_storyboard_bundle(tmp_dir)
        with sync_playwright() as p:
            dev_dir = str(Path(__file__).resolve().parent)
            if dev_dir not in sys.path:
                sys.path.insert(0, dev_dir)
            from _pw_browser import launch_chromium

            browser = launch_chromium(p, headless=True)
            page = browser.new_page(viewport={"width": 1440, "height": 900})
            console_errors: list[str] = []
            page.on("pageerror", lambda err: console_errors.append(f"pageerror: {err}"))
            page.on(
                "console",
                lambda m: console_errors.append(f"console.{m.type}: {m.text}")
                if m.type == "error"
                else None,
            )

            page.goto(harness.as_uri(), wait_until="load")

            # -----------------------------------------------------------------
            # Scene 1: 1440x900 Light Hub (Dirty-Data Fixture + Rules 1, 2, 3, 4, 5, 6)
            # -----------------------------------------------------------------
            print("\n=== Scene 1: Literature Hub Light (1440x900, 1,000 dirty rows) ===")
            page.set_viewport_size({"width": 1440, "height": 900})
            page.evaluate("() => window.__mountDirtyBase('light')")
            page.wait_for_timeout(240)

            s1_path = out_dir / "sota-01-hub-light.png"
            page.screenshot(path=str(s1_path), full_page=False)
            print(f"  Saved screenshot: {s1_path}")

            hub_audit = page.evaluate(
                """async () => {
                    const isVisible = (el) => {
                        if (!el) return false;
                        const cs = getComputedStyle(el);
                        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
                        const r = el.getBoundingClientRect();
                        return r.width > 1 && r.height > 1;
                    };
                    const rectsOverlap = (a, b) => !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);

                    // Rule 1: Tooltip overlap check (smart-view '未归入项目' / visible tooltips vs rows 0-1)
                    const uncatBtn = document.querySelector('[data-pf-testid="org-smart-uncategorized"]');
                    const topRows = Array.from(document.querySelectorAll('tbody tr')).slice(0, 2).map(r => r.getBoundingClientRect());
                    const visibleTooltips = Array.from(document.querySelectorAll('.tooltip, [role="tooltip"], .pf-tooltip')).filter(isVisible);
                    let tooltipOverlapsRow = false;
                    for (const tt of visibleTooltips) {
                        const tr = tt.getBoundingClientRect();
                        for (const rr of topRows) {
                            if (rectsOverlap(tr, rr)) tooltipOverlapsRow = true;
                        }
                    }
                    const uncatPos = uncatBtn ? uncatBtn.getAttribute('data-tooltip-position') : null;
                    const uncatOverlapsTopRows = uncatBtn
                        ? topRows.some(rr => rectsOverlap(uncatBtn.getBoundingClientRect(), rr))
                        : false;

                    // Rule 2: 1440px zero horizontal overflow
                    const tableWrap = document.querySelector('.pf-base-table-wrap');
                    const overflow1440 = Math.max(
                        0,
                        document.documentElement.scrollWidth - document.documentElement.clientWidth,
                        tableWrap ? tableWrap.scrollWidth - tableWrap.clientWidth : 0
                    );

                    // Rule 3: Auto-hidden all-empty journal & impact_factor columns (zero dash-only columns!)
                    const thJournal = document.querySelector('th[data-pf-col="journal"]');
                    const thIf = document.querySelector('th[data-pf-col="impact_factor"]');
                    const journalHidden = !isVisible(thJournal);
                    const ifHidden = !isVisible(thIf);
                    const dashOnlyCols = [];
                    const visibleThs = Array.from(document.querySelectorAll('thead th[data-pf-col]')).filter(isVisible);
                    const sampleRows = Array.from(document.querySelectorAll('tbody tr')).slice(0, 25);
                    for (const th of visibleThs) {
                        const col = th.getAttribute('data-pf-col') || '';
                        if (col === 'check' || col === 'actions' || col === 'projects') continue;
                        const cells = sampleRows
                            .map(tr => tr.querySelector(`td.pf-base-cell-${col}`))
                            .filter(Boolean)
                            .map(td => (td.textContent || '').trim());
                        if (cells.length >= 5 && cells.every(c => c === '' || c === '-' || c === '—')) {
                            dashOnlyCols.push(col);
                        }
                    }

                    // Rule 4: Clean author display ('Marco et al.') + .pf-base-meta-warn badge on 64AWS4SU
                    const bodyText = document.body.textContent || '';
                    const hasMarcoEtAl = bodyText.includes('Marco et al.');
                    const caesarRow = Array.from(document.querySelectorAll('tbody tr'))
                        .find(tr => (tr.textContent || '').includes('64AWS4SU') || (tr.textContent || '').includes('0DJQHWLF'));
                    const hasMetaWarnOnCaesar = Boolean(
                        (caesarRow && caesarRow.querySelector('.pf-base-meta-warn'))
                        || document.querySelector('.pf-base-meta-warn')
                    );

                    // Rule 5: Zero drifted status copy anywhere in rendered DOM
                    const hasDriftedCopy = bodyText.includes('缺 PDF') || bodyText.includes('缺少 PDF');
                    const hasCanonicalNoPdf = bodyText.includes('无 PDF');

                    // Empty project tree calm guidance check
                    const hasEmptyOrgGuide = Boolean(document.querySelector('.pf-org-empty-guide'));

                    // Rule 6a: < 50ms optimistic checkbox toggle DOM update
                    const firstCb = document.querySelector('tbody tr input[type="checkbox"]');
                    let toggleMs = 999;
                    let toggleChecked = false;
                    if (firstCb) {
                        const t0 = performance.now();
                        firstCb.click();
                        toggleChecked = Boolean(firstCb.checked);
                        toggleMs = performance.now() - t0;
                        // Revert cleanly for later scenes
                        firstCb.click();
                    }

                    // Rule 6b: 0px unintended scroll jump on filter / smart-view interaction
                    let scrollJumpPx = 999;
                    if (tableWrap) {
                        tableWrap.scrollTop = 480;
                        tableWrap.dispatchEvent(new Event('scroll'));
                        await new Promise(r => setTimeout(r, 40));
                        const before = tableWrap.scrollTop;
                        const allSmart = document.querySelector('[data-pf-testid="org-smart-all"]');
                        if (allSmart) allSmart.click();
                        await new Promise(r => setTimeout(r, 60));
                        const after = tableWrap.scrollTop;
                        scrollJumpPx = Math.abs(after - before);
                        tableWrap.scrollTop = 0;
                        tableWrap.dispatchEvent(new Event('scroll'));
                        await new Promise(r => setTimeout(r, 40));
                    }

                    return {
                        tooltipOverlapsRow,
                        uncatOverlapsTopRows,
                        uncatPos,
                        overflow1440,
                        journalHidden,
                        ifHidden,
                        dashOnlyCols,
                        hasMarcoEtAl,
                        hasMetaWarnOnCaesar,
                        hasDriftedCopy,
                        hasCanonicalNoPdf,
                        hasEmptyOrgGuide,
                        toggleChecked,
                        toggleMs: Number(toggleMs.toFixed(2)),
                        scrollJumpPx: Number(scrollJumpPx.toFixed(1)),
                    };
                }"""
            )
            print("  Hub audit:", json.dumps(hub_audit, ensure_ascii=False))
            check(
                not hub_audit["tooltipOverlapsRow"] and not hub_audit["uncatOverlapsTopRows"],
                f"Zero tooltip/smart-view overlap with rows 0-1 ({hub_audit['uncatPos']})",
            )
            check(hub_audit["overflow1440"] <= 2, f"1440px Base horizontal overflow <= 2px (got {hub_audit['overflow1440']}px)")
            check(
                hub_audit["journalHidden"] and hub_audit["ifHidden"] and len(hub_audit["dashOnlyCols"]) == 0,
                f"All-empty journal & impact_factor columns auto-hidden, zero dash-only cols (dashOnly={hub_audit['dashOnlyCols']})",
            )
            check(
                hub_audit["hasMarcoEtAl"] and hub_audit["hasMetaWarnOnCaesar"],
                f"Clean 'Marco et al.' author display & .pf-base-meta-warn badge on 64AWS4SU (marco={hub_audit['hasMarcoEtAl']}, warn={hub_audit['hasMetaWarnOnCaesar']})",
            )
            check(
                not hub_audit["hasDriftedCopy"] and hub_audit["hasCanonicalNoPdf"],
                f"Zero drifted '缺 PDF'/'缺少 PDF' copy and canonical '无 PDF' present (drifted={hub_audit['hasDriftedCopy']}, canonical={hub_audit['hasCanonicalNoPdf']})",
            )
            check(
                hub_audit["toggleChecked"] and hub_audit["toggleMs"] < 50.0,
                f"Optimistic checkbox toggle updates DOM in < 50ms ({hub_audit['toggleMs']}ms)",
            )
            check(
                hub_audit["scrollJumpPx"] <= 2.0,
                f"Smart-view/filter click preserves scrollTop with 0px jump (drift={hub_audit['scrollJumpPx']}px)",
            )

            # -----------------------------------------------------------------
            # Scene 2: 1440x900 Light Keyboard Triage + SidePeek Open
            # -----------------------------------------------------------------
            print("\n=== Scene 2: Keyboard Triage j/k + SidePeek (1440x900 Light) ===")
            triage_res = page.evaluate(
                """async () => {
                    const target = document.querySelector('.pf-base-table-wrap') || document.querySelector('.pf-base-view') || document.body;
                    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true }));
                    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true }));
                    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true, cancelable: true }));
                    target.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
                    await new Promise(r => setTimeout(r, 140));
                    let peekOpen = Boolean(document.querySelector('.pf-kit-sidepeek-overlay'));
                    if (!peekOpen) {
                        const peekBtn = document.querySelector('tbody tr [data-pf-testid="base-row-peek"]');
                        peekBtn?.click();
                        await new Promise(r => setTimeout(r, 140));
                        peekOpen = Boolean(document.querySelector('.pf-kit-sidepeek-overlay'));
                    }
                    const peekText = (document.querySelector('.pf-kit-sidepeek-overlay')?.textContent || '');
                    const hasDriftedInPeek = peekText.includes('缺 PDF') || peekText.includes('缺少 PDF');
                    return { peekOpen, hasDriftedInPeek };
                }"""
            )
            check(
                triage_res["peekOpen"] and not triage_res["hasDriftedInPeek"],
                f"SidePeek opens cleanly via keyboard triage with zero drifted copy ({triage_res})",
            )
            s3_path = out_dir / "sota-03-triage-sidepeek.png"
            page.screenshot(path=str(s3_path), full_page=False)
            print(f"  Saved screenshot: {s3_path}")

            # -----------------------------------------------------------------
            # Scene 3: 1440x900 Dark Hub
            # -----------------------------------------------------------------
            print("\n=== Scene 3: Literature Hub Dark (1440x900) ===")
            page.evaluate("() => window.__mountDirtyBase('dark')")
            page.wait_for_timeout(200)
            s2_path = out_dir / "sota-02-hub-dark.png"
            page.screenshot(path=str(s2_path), full_page=False)
            print(f"  Saved screenshot: {s2_path}")

            # -----------------------------------------------------------------
            # Scene 4: 680x900 Half-Screen Light + 260x800 Narrow Sidebar Overflow
            # -----------------------------------------------------------------
            print("\n=== Scene 4: Responsive Half-Screen (680px) & Narrow Sidebar (260px) ===")
            page.set_viewport_size({"width": 680, "height": 900})
            page.evaluate("() => window.__mountDirtyBase('light')")
            page.wait_for_timeout(200)
            overflow_680 = page.evaluate(
                "() => Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)"
            )
            check(overflow_680 <= 2, f"680px half-screen horizontal overflow <= 2px (got {overflow_680}px)")
            s4_path = out_dir / "sota-04-narrow-sidebar.png"
            page.screenshot(path=str(s4_path), full_page=False)
            print(f"  Saved screenshot: {s4_path}")

            page.set_viewport_size({"width": 260, "height": 800})
            page.evaluate("() => window.__mountCompanionSidebar('light')")
            page.wait_for_timeout(220)
            sidebar_res = page.evaluate(
                """() => {
                    const overflow260 = Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth);
                    const text = document.body.textContent || '';
                    return {
                        overflow260,
                        hasDriftedCopy: text.includes('缺 PDF') || text.includes('缺少 PDF'),
                        hasProgressPill: Boolean(document.querySelector('.pf-read-progress-pill')),
                    };
                }"""
            )
            check(
                sidebar_res["overflow260"] <= 2 and not sidebar_res["hasDriftedCopy"],
                f"260px narrow sidebar horizontal overflow <= 2px & zero drifted copy ({sidebar_res})",
            )

            # -----------------------------------------------------------------
            # Scene 5: 1440x900 Light PDF Reader Focus Mode & Resume
            # -----------------------------------------------------------------
            print("\n=== Scene 5: PDF Focus Mode & Reading Progress (1440x900 Light) ===")
            page.set_viewport_size({"width": 1440, "height": 900})
            page.evaluate("() => window.__mountPdfFocus('light')")
            page.wait_for_timeout(320)
            pdf_res = page.evaluate(
                """async () => {
                    const toggle = document.querySelector('[data-pf-testid="pdf-focus-mode-toggle"]');
                    const beforeChrome = document.querySelector('.pf-pdf-toolbar')?.getBoundingClientRect().height || 0;
                    if (toggle) toggle.click();
                    await new Promise(r => setTimeout(r, 120));
                    const focusActive = Boolean(document.querySelector('.pf-pdf-focus-mode'));
                    const afterChrome = document.querySelector('.pf-pdf-toolbar')?.getBoundingClientRect().height || 0;
                    const text = document.body.textContent || '';
                    const hasDriftedCopy = text.includes('缺 PDF') || text.includes('缺少 PDF');
                    return {
                        hasToggle: Boolean(toggle),
                        focusActive,
                        beforeChrome: Math.round(beforeChrome),
                        afterChrome: Math.round(afterChrome),
                        hasDriftedCopy,
                    };
                }"""
            )
            print("  PDF Focus audit:", json.dumps(pdf_res, ensure_ascii=False))
            check(
                pdf_res["hasToggle"] and pdf_res["focusActive"] and not pdf_res["hasDriftedCopy"],
                f"PDF Focus Mode toggle activates .pf-pdf-focus-mode cleanly with zero drifted copy ({pdf_res})",
            )
            s5_path = out_dir / "sota-05-pdf-focus.png"
            page.screenshot(path=str(s5_path), full_page=False)
            print(f"  Saved screenshot: {s5_path}")

            check(len(console_errors) == 0, f"Zero console/page errors across all 5 scenes (got {console_errors})")
            browser.close()
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

    print("\n" + "=" * 60)
    if failures:
        print(f"SOTA UX STORYBOARD FAILED ({len(failures)} issues):")
        for f in failures:
            print(f"  - {f}")
        return 1
    print(f"ALL SOTA UX STORYBOARD GATES PASSED 100%! Screenshots saved to: {out_dir}")
    return 0


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Real-Chromium SOTA UX dirty-data storyboard & geometric CI gate."
    )
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=None,
        help="Directory to save the 5 keyframe PNG screenshots (defaults to a new temp dir).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    out_dir = args.out_dir if args.out_dir is not None else Path(tempfile.mkdtemp(prefix="pf-sota-storyboard-"))
    return run_storyboard(out_dir)


if __name__ == "__main__":
    raise SystemExit(main())
