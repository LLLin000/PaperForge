#!/usr/bin/env python3
"""
Brutal Real-Chromium Interactive Chaos & Stress Test for:
  1. Literature Base Table (`PaperForgeBasesView` — 2,000 rows, column drag resize,
     hover opaque mask, rapid sort/filter/select-all, progressOnly scroll stability)
  2. Settings V2.1 6-Tab Surface (`settings-v21-layout.ts` — narrow 720px & wide 1180px
     tab non-overlap, rapid 24-click tab storm, Ollama keyless save, single-box model
     selector fetch/custom restore, Fetch university dedup)
  3. Companion & Library Sidebars (`PaperForgeStatusView` in `dashboard.ts` — Zotero
     collection scope filtering, out-of-order async paper switch race, rapid lens
     switches, narrow 260px sidebar zero horizontal overflow & full-width author row)
  4. Zero console/page errors across all 3 production UI surfaces.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
PLUGIN_DIR = REPO_ROOT / "paperforge" / "plugin"


def build_ui_bundle(tmp_dir: Path) -> Path:
    shim_path = tmp_dir / "obsidian_shim.ts"
    shim_path.write_text(
        """
export const Platform = { isWin: true, isDesktop: true, resourcePathPrefix: "app://local/" };
export function getLanguage() { return "zh"; }
export class Notice { constructor(_msg: string, _timeout?: number) {} }
export class Scope { register() {} unregister() {} }
export const Keymap = { isModEvent: () => false };
export class Component { load() {} unload() {} register(_fn: any) {} registerEvent(_ev: any) {} registerDomEvent(el: any, ev: string, cb: any, opts?: any) { el.addEventListener(ev, cb, opts); } }
export class BasesView extends Component {
  containerEl: HTMLElement;
  app: any;
  config: any;
  data: any;
  constructor(_controller?: any) { super(); this.containerEl = document.createElement("div"); }
}
export class ItemView extends Component {
  leaf: any;
  app: any;
  containerEl: HTMLElement;
  contentEl: HTMLElement;
  constructor(leaf: any) {
    super();
    this.leaf = leaf;
    this.app = leaf?.app;
    this.containerEl = document.createElement("div");
    this.containerEl.appendChild(document.createElement("div"));
    this.contentEl = document.createElement("div");
    this.containerEl.appendChild(this.contentEl);
  }
  getViewType() { return ""; }
  getDisplayText() { return ""; }
}
export class Modal {
  app: any;
  contentEl: HTMLElement;
  modalEl: HTMLElement;
  constructor(app: any) { this.app = app; this.modalEl = document.createElement("div"); this.contentEl = document.createElement("div"); this.modalEl.appendChild(this.contentEl); }
  open() {}
  close() {}
}
export class Menu {
  addItem(cb: any) { cb({ setTitle: () => ({ setIcon: () => ({ onClick: () => ({}) }) }) }); return this; }
  addSeparator() { return this; }
  showAtMouseEvent() {}
}
export class TFile { path = ""; basename = ""; name = ""; extension = "md"; }
export class MarkdownRenderer { static async render(_a: any, md: string, el: HTMLElement) { el.textContent = md; } }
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
      addOption(v: string, label: string) { const o = document.createElement("option"); o.value = v; o.textContent = label; sel.appendChild(o); return api; },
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
""",
        encoding="utf-8",
    )

    fs_shim = tmp_dir / "fs_shim.ts"
    fs_shim.write_text(
        "export const promises = { readFile: async () => new Uint8Array() }; export function existsSync() { return false; } export function readFileSync() { return ''; }\n",
        encoding="utf-8",
    )

    base_src = (PLUGIN_DIR / "src" / "views" / "paperforge-base-view.ts").resolve().as_posix()
    dash_src = (PLUGIN_DIR / "src" / "views" / "dashboard.ts").resolve().as_posix()
    set_src = (PLUGIN_DIR / "src" / "settings-v21-layout.ts").resolve().as_posix()
    vh_src = (PLUGIN_DIR / "src" / "views" / "vault-health-panel.ts").resolve().as_posix()
    const_src = (PLUGIN_DIR / "src" / "constants.ts").resolve().as_posix()

    entry_path = tmp_dir / "entry.ts"
    entry_path.write_text(
        f"""
import {{ PaperForgeBasesView }} from "{base_src}";
import {{ PaperForgeStatusView }} from "{dash_src}";
import {{
  renderV21TopBar,
  renderKernelStateStrip,
  renderV21OverviewTab,
  renderV21ZoteroTab,
  renderV21OcrEmbedTab,
  renderV21ReadingTransTab,
  renderV21FetchTab,
  renderV21KernelStorageTab,
}} from "{set_src}";
import {{ renderVaultHealthPanel }} from "{vh_src}";
import {{ DEFAULT_SETTINGS }} from "{const_src}";

// Polyfill Obsidian HTMLElement helpers in browser
const proto = HTMLElement.prototype as any;
if (!proto.empty) proto.empty = function () {{ this.textContent = ""; }};
if (!proto.addClass) proto.addClass = function (...cls: string[]) {{ for (const c of cls) if (c) this.classList.add(...c.split(/\\s+/).filter(Boolean)); return this; }};
if (!proto.removeClass) proto.removeClass = function (...cls: string[]) {{ for (const c of cls) if (c) this.classList.remove(...c.split(/\\s+/).filter(Boolean)); return this; }};
if (!proto.toggleClass) proto.toggleClass = function (c: string, v?: boolean) {{ this.classList.toggle(c, v); return this; }};
if (!proto.setText) proto.setText = function (t: string) {{ this.textContent = t; return this; }};
if (!proto.setAttr) proto.setAttr = function (k: string, v: any) {{ if (v === null || v === undefined || v === false) this.removeAttribute(k); else this.setAttribute(k, String(v)); return this; }};
if (!proto.setAttrs) proto.setAttrs = function (obj: Record<string, any>) {{ for (const [k, v] of Object.entries(obj || {{}})) this.setAttr(k, v); return this; }};
if (!proto.createEl) proto.createEl = function (tag: string, opts?: any) {{
  const el = document.createElement(tag);
  if (typeof opts === "string") el.className = opts;
  else if (opts) {{
    if (opts.cls) el.className = Array.isArray(opts.cls) ? opts.cls.join(" ") : opts.cls;
    if (opts.text !== undefined) el.textContent = opts.text;
    if (opts.title) el.title = opts.title;
    if (opts.type) (el as any).type = opts.type;
    if (opts.value !== undefined) (el as any).value = opts.value;
    if (opts.placeholder) (el as any).placeholder = opts.placeholder;
    if (opts.href) (el as any).href = opts.href;
    if (opts.attr) for (const [k, v] of Object.entries(opts.attr)) el.setAttribute(k, String(v));
  }}
  this.appendChild(el);
  return el;
}};
if (!proto.createDiv) proto.createDiv = function (opts?: any) {{ return this.createEl("div", opts); }};
if (!proto.createSpan) proto.createSpan = function (opts?: any) {{ return this.createEl("span", opts); }};

// ===== 1. LITERATURE BASE MOUNT (2,000 rows) =====
(window as any).__mountBase = () => {{
  const root = document.getElementById("stage")!;
  root.textContent = "";
  const stateListeners: Array<(p?: any) => void> = [];
  const rows: Record<string, any> = {{}};
  const entries: any[] = [];
  const journals = ["Radiology", "Nature Medicine", "Lancet Digit Health", "Eur Radiol", "J Shoulder Elbow Surg"];
  const domains = ["Liver MRI", "Orthopedics", "Radiomics", "Oncology"];
  for (let i = 1; i <= 2000; i++) {{
    const key = "PFK_" + String(i).padStart(4, "0");
    const isZh = i % 5 === 0;
    const title = isZh
      ? `基于多参数 MRI 的单发肝细胞癌早期复发个体化预测模型研究（队列 #${{i}}）`
      : `Multicenter validation of deep MRI radiomics risk score for hepatocellular carcinoma cohort #${{i}}`;
    const row = {{
      zotero_key: key,
      title,
      first_author: i % 3 === 0 ? "Zhang W, Chen L, Tanaka K" : "Takubo Y, Morihara T",
      year: String(2018 + (i % 9)),
      journal: journals[i % journals.length],
      journal_partition: i % 2 === 0 ? "Q1 · 1区" : "Q2 · 2区",
      impact_factor: (3.2 + (i % 15)).toFixed(1),
      domain: domains[i % domains.length],
      collections: [i % 2 === 0 ? "HCC MRI" : "Shoulder"],
      projects: i % 3 === 1 ? ["骨科生物力学"] : i % 3 === 2 ? ["课题分组 #1"] : [],
      org_folder_ids: i % 3 === 1 ? ["f_root"] : i % 3 === 2 ? ["f_1"] : [],
      has_pdf: true,
      do_ocr: false,
      analyze: i % 3 === 0,
      ocr_status: i % 20 === 0 ? "failed" : i % 4 === 0 ? "pending" : "done",
      deep_reading_status: i % 3 === 0 ? "done" : "pending",
      main_note_path: `Resources/Literature/${{key}}/${{key}}.md`,
      user_ann_count: i % 5,
      agent_ann_count: i % 4,
      memory_facet_count: i % 3,
      needs_diagnostic: i % 20 === 0,
    }};
    rows[key] = row;
    // Deliberately mimic Obsidian Bases Entry WITHOUT .hasKey() to verify regression immunity!
    entries.push({{
      file: {{ path: row.main_note_path, basename: key, name: key + ".md", extension: "md" }},
      getValue: (prop: string) => {{
        const p = String(prop).replace(/^note\\./, "");
        return {{ data: (row as any)[p] ?? "", toString: () => String((row as any)[p] ?? "") }};
      }},
    }});
  }}
  const snapshot = {{ ok: true, count: 2000, rows }};
  const host: any = {{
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
        folders: Array.from({{ length: 18 }}, (_, idx) => ({{
          id: idx === 0 ? "f_root" : `f_${{idx}}`,
          parent_id: idx === 0 ? null : idx <= 5 ? "f_root" : null,
          name: idx === 0 ? "骨科生物力学" : `课题分组 #${{idx}}`,
          color: "",
          sort_order: idx,
          path: idx === 0 ? "骨科生物力学" : idx <= 5 ? `骨科生物力学/课题分组 #${{idx}}` : `课题分组 #${{idx}}`,
          count: 10 + idx,
        }})),
        memberships: Object.fromEntries(
          Object.values(rows)
            .filter((r: any) => Array.isArray(r.org_folder_ids) && r.org_folder_ids.length > 0)
            .map((r: any) => [r.zotero_key, [...r.org_folder_ids]])
        ),
        counts: {{ total: 2000, uncategorized: 666, missing_pdf: 0 }},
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
    getOrder: () => ["file.name", "note.title", "note.first_author", "note.journal", "note.year", "note.impact_factor", "note.projects", "note.ocr_status"],
    getDisplayName: (id: string) => id.replace(/^(note|file)\\./, ""),
  }};
  (view as any).data = {{ data: entries, groupedData: [{{ key: null, entries }}] }};
  view.onload();
  view.onDataUpdated();

  (window as any).__BASE_VIEW__ = view;
  (window as any).__FIRE_PROGRESS_TICK__ = (i: number) => {{
    for (const cb of stateListeners) cb({{ progressOnly: true, changedKeys: ["PFK_000" + ((i % 9) + 1)] }});
  }};
}};

// ===== 2. SETTINGS V2.1 MOUNT =====
(window as any).__mountSettings = () => {{
  const root = document.getElementById("stage")!;
  root.textContent = "";
  const settings: any = {{ ...DEFAULT_SETTINGS, language: "zh" }};
  let activeTab: any = "overview";
  const secretCalls: any[] = [];
  const configSaves: any[] = [];
  let hostSaves = 0;
  (window as any).__SETTINGS_SECRET_CALLS__ = secretCalls;
  (window as any).__SETTINGS_CONFIG_SAVES__ = configSaves;
  (window as any).__SETTINGS_HOST_SAVES__ = () => hostSaves;

  const fakeClient: any = {{
    async kernelState() {{
      return {{
        ok: true,
        engine_capabilities: {{
          daemon: {{ available: true, version: "2.1.8" }},
          ocr_rs: {{ available: true }},
          embed: {{ available: true }},
          trans: {{ available: true, version: "0.4.1" }},
          fetch: {{ available: true, version: "0.1.4" }},
          python_optional: {{ required: false }},
        }},
      }};
    }},
    async nativeConfigGet() {{
      return {{
        ok: true,
        config: {{
          trans_provider: "deepseek",
          trans_base_url: "https://api.deepseek.com/v1",
          trans_model: "deepseek-chat",
          trans_target_lang: "zh",
          trans_font_preset: "medium_serif",
          trans_default_view: "translated",
          ocr_provider: "mineru",
          embed_provider: "onnx_local",
          fetch_school_id: "zju",
          fetch_school_mode: "auto",
        }},
        secrets_configured: {{ trans: false, ocr: true, embedding: false }},
      }};
    }},
    async nativeConfigSet(patch: any) {{
      configSaves.push(patch);
      return {{ ok: true }};
    }},
    async nativeProviderModels(_req: any) {{
      return {{ ok: true, models: ["qwen2.5:14b", "llama3.1:8b", "deepseek-r1:14b"] }};
    }},
    async nativeFetchStatus() {{ return {{ ok: true, available: true, chrome_session_ready: true }}; }},
    async nativeFetchDiagnostics() {{ return {{ ok: true, proxy_detected: false, school_connected: false, chrome_session_ready: true }}; }},
    async nativeFetchSchools() {{
      return {{
        ok: true,
        schools: [
          {{ id: "zju", name: "浙江大学 (ZJU)", protocols: ["direct", "webvpn"] }},
          {{ id: "zju_webvpn", name: "浙江大学 (ZJU)", protocols: ["webvpn"] }},
          {{ id: "pku", name: "北京大学 (PKU)", protocols: ["direct", "webvpn"] }},
          {{ id: "tsinghua", name: "清华大学 (THU)", protocols: ["webvpn"] }},
        ],
      }};
    }},
    async nativeTransStatus() {{ return {{ ok: true, available: true, version: "0.4.1" }}; }},
    async nativeEmbedStatus() {{ return {{ ok: true, available: true, indexed_units: 29968, provider: "model2vec" }}; }},
    async nativeZoteroCollections() {{ return {{ ok: true, collections: [{{ key: "C1", name: "HCC MRI", item_count: 18 }}] }}; }},
  }};

  const renderAll = () => {{
    root.textContent = "";
    const wrap = document.createElement("div");
    wrap.className = "pf-settings-container pf-v21-settings";
    wrap.style.cssText = "width:100%;height:100%;overflow-y:auto;padding:16px 20px;box-sizing:border-box;";
    root.appendChild(wrap);
    const host: any = {{
      isZh: true,
      version: "2.1.8",
      settings,
      getClient: () => fakeClient,
      saveSettings: async () => {{ hostSaves += 1; }},
      refresh: () => renderAll(),
      setActiveTab: (tab: any) => {{ activeTab = tab; renderAll(); }},
      getCachedCollections: () => [{{ key: "C1", name: "HCC MRI", count: 18 }}],
      rescanZotero: () => {{}},
      pickFolder: async () => null,
      applyLibraryAndSync: () => {{}},
      runManualSync: () => {{}},
      authSetSecret: async (kind: string, val: string) => {{ secretCalls.push({{ kind, val }}); return {{ ok: true }}; }},
      renderOverviewBody: (el: HTMLElement) => {{ el.createDiv({{ cls: "pf-set-section", text: "Overview Control Center Ready" }}); }},
      renderAppearanceBody: (el: HTMLElement) => {{ el.createDiv({{ cls: "pf-set-section", text: "Appearance Body" }}); }},
      renderStorageBody: (el: HTMLElement) => {{ el.createDiv({{ cls: "pf-storage-tab", text: "Storage Explorer Ready" }}); }},
      renderHelpBody: (el: HTMLElement) => {{ el.createDiv({{ cls: "pf-set-section", text: "Help Body" }}); }},
      copyDiagnostic: () => {{}},
      getKernelState: async () => fakeClient.kernelState(),
      getAgentPlatformChoices: () => [],
      getAgentPresenceLabel: () => ({{ label: "Ready", tone: "ok" }}),
    }};
    renderV21TopBar(wrap, host, activeTab);
    renderKernelStateStrip(wrap, host);
    const body = document.createElement("div");
    body.className = "pf-v21-tab-body";
    wrap.appendChild(body);
    if (activeTab === "overview") renderV21OverviewTab(body, host);
    else if (activeTab === "zotero") renderV21ZoteroTab(body, host);
    else if (activeTab === "ocr_embed") renderV21OcrEmbedTab(body, host);
    else if (activeTab === "reading_trans") renderV21ReadingTransTab(body, host);
    else if (activeTab === "fetch") renderV21FetchTab(body, host);
    else if (activeTab === "kernel_storage") renderV21KernelStorageTab(body, host);
  }};

  renderAll();
  (window as any).__SETTINGS_SET_TAB__ = (tab: string) => {{ activeTab = tab; renderAll(); }};
}};

// ===== 2B. TAB 6 VAULT HEALTH VISUAL CRAFT MOUNT =====
(window as any).__mountTab6 = (theme: "light" | "dark" = "light") => {{
  document.body.className = theme === "dark" ? "theme-dark pf-theme-obsidian" : "theme-light pf-theme-obsidian";
  const root = document.getElementById("stage")!;
  root.textContent = "";
  const wrap = document.createElement("div");
  wrap.className = "pf-settings-container pf-v21-settings pf-settings-scope pf-scope-obsidian";
  wrap.style.cssText = "width:100%;height:100%;overflow-y:auto;padding:20px 24px;box-sizing:border-box;background:var(--background-primary);color:var(--text-normal);";
  root.appendChild(wrap);

  const report: any = {{
    scan_id: "scan-visual-craft-1",
    mode: "deep",
    scanned_at: "2026-12-26T10:30:00Z",
    elapsed_ms: 412,
    counts: {{ tier0: 1, tier1: 1, tier2: 2, tier3: 1, total: 5, actionable: 4 }},
    blocked_reason: null,
    vault_state_seq: 42,
    findings: [
      {{
        finding_id: "hf-t3-unique",
        check_id: "workspace.coexisting_legacy_note",
        category: "workspace",
        tier: 3,
        title_zh: "发现含独特内容的旧版笔记（已保护）",
        title_en: "Legacy notes with unique content (protected)",
        summary_zh: "这 5 篇旧版笔记包含与主笔记不同的批注或段落，系统不会自动修改或移走。",
        summary_en: "These 5 legacy notes contain unique prose and will never be touched automatically.",
        affected_count: 5,
        reclaimable_bytes: 0,
        safety_evidence: {{}},
        samples: ["P0000017 - Paper Title 17.md", "P0000199 - Paper Title 199.md", "P0000412 - Paper Title 412.md"],
        action_kind: "manual_review",
        reversible: true,
        barrier_required: false,
        dismissed: false,
      }},
      {{
        finding_id: "hf-t2-nested",
        check_id: "workspace.nested_same_name_dir",
        category: "workspace",
        tier: 2,
        title_zh: "重复的嵌套文献目录",
        title_en: "Duplicate nested literature folders",
        summary_zh: "检测到 995 个内容完全一致的旧嵌套目录副本，确认后将整批移入可恢复回收站。",
        summary_en: "995 identical nested folder copies can be safely moved to recoverable Trash.",
        affected_count: 995,
        reclaimable_bytes: 19293798,
        safety_evidence: {{}},
        samples: ["Resources/Literature/Literature/P0000001 - Paper Title 1", "P0000002 - Paper Title 2"],
        action_kind: "archive_to_trash",
        reversible: true,
        barrier_required: false,
        dismissed: false,
      }},
      {{
        finding_id: "hf-t2-legacy",
        check_id: "workspace.coexisting_legacy_note",
        category: "workspace",
        tier: 2,
        title_zh: "可安全归档的旧版重复笔记",
        title_en: "Safe-to-archive legacy duplicate notes",
        summary_zh: "已逐行比对确认与当前主笔记内容一致，移入回收站后随时可整批放回原处。",
        summary_en: "Line-verified duplicates of canonical notes; restore anytime from Trash.",
        affected_count: 995,
        reclaimable_bytes: 4404019,
        safety_evidence: {{}},
        samples: ["Ortho/P0000001 - Paper Title 1/P0000001 - Paper Title 1.md"],
        action_kind: "archive_to_trash",
        reversible: true,
        barrier_required: false,
        dismissed: false,
      }},
      {{
        finding_id: "hf-t1-journal",
        check_id: "layout.interrupted_migration",
        category: "layout",
        tier: 1,
        title_zh: "检测到未清理的迁移日志",
        title_en: "Leftover migration log found",
        summary_zh: "上次迁移留下的过程日志已无用途，可一键核验并移入回收站。",
        summary_en: "A leftover log from a finished migration can be safely archived.",
        affected_count: 1,
        reclaimable_bytes: 4096,
        safety_evidence: {{}},
        samples: [".migration-journal.json"],
        action_kind: "one_click",
        reversible: true,
        barrier_required: false,
        dismissed: false,
      }},
      {{
        finding_id: "hf-t0-compact",
        check_id: "index.db_integrity_or_drift",
        category: "index",
        tier: 0,
        title_zh: "索引空间待自动整理",
        title_en: "Index storage compaction ready",
        summary_zh: "后台可在空闲时自动回收冗余索引空间，不影响任何笔记内容。",
        summary_en: "Unused index space can be reclaimed silently without touching notes.",
        affected_count: 1,
        reclaimable_bytes: 12582912,
        safety_evidence: {{}},
        samples: ["index-cache"],
        action_kind: "auto_heal",
        reversible: true,
        barrier_required: false,
        dismissed: false,
      }},
    ],
  }};

  renderVaultHealthPanel(wrap, {{
    isZh: true,
    getCachedHealth: () => report,
    scanHealth: async () => report,
    applyHealth: async () => ({{ ok: true, dry_run: false, applied: [], skipped: [], failed: [], trash_batch_ids: [], audit_event_ids: [], rescan_summary: {{}} }}),
    dismissFinding: async () => true,
    getHistory: async () => [
      {{
        event_id: "ev-batch-1",
        timestamp: "2026-12-26T10:12:45Z",
        action: "archive_to_trash",
        check_id: "workspace.nested_same_name_dir",
        finding_id: "hf-t2-nested",
        tier: 2,
        affected_count: 995,
        status: "ok",
        summary: "已将 995 个重复嵌套目录移入可恢复回收站（18.4 MB）",
        trash_batch_id: "tb-visual-demo-001",
      }},
      {{
        event_id: "ev-journal-2",
        timestamp: "2026-12-25T18:05:11Z",
        action: "one_click",
        check_id: "layout.interrupted_migration",
        finding_id: "hf-t1-journal",
        tier: 1,
        affected_count: 1,
        status: "ok",
        summary: "已核验并清理 1 份旧迁移日志",
        trash_batch_id: null,
      }},
    ],
    restoreTrashBatch: async () => ({{ ok: true }}),
    notify: () => {{}},
  }});
}};

// ===== 3. SIDEBAR MOUNT (Library + Companion Paper Mode) =====
(window as any).__mountSidebar = async () => {{
  const root = document.getElementById("stage")!;
  root.textContent = "";
  const collections = [
    {{ key: "C1", name: "HCC MRI", item_count: 12, parent_key: "" }},
    {{ key: "C1_SUB", name: "MERIS Validation", item_count: 5, parent_key: "C1" }},
  ];
  for (let i = 1; i <= 18; i++) {{
    collections.push({{ key: "UNSEL_" + i, name: "Unselected Group " + i, item_count: i + 3, parent_key: "" }});
  }}

  const fakeClient: any = {{
    async backendVersion() {{ return {{ ok: true, version: "2.1.8" }}; }},
    async health() {{ return {{ ok: true }}; }},
    async status() {{ return {{ ok: true, count: 2 }}; }},
    async nativeZoteroCollections() {{ return {{ ok: true, collections }}; }},
    async librarySnapshot() {{
      return {{
        ok: true,
        items: [
          {{ key: "PAPER_SLOW", title: "Slow Loading Legacy Study", authors: ["Old Author A", "Old Author B"], year: "2020", journal: "Old Journal", collections: ["HCC MRI"], ocr_status: "done" }},
          {{ key: "PAPER_FAST", title: "MERIS Fast Winning Paper Title", authors: ["Wei Zhang", "Lin Chen", "Kenji Tanaka", "Maria Garcia", "David Kim"], year: "2026", journal: "Radiology", journal_partition: "Q1 · 中科院1区", impact_factor: "15.2", collections: ["HCC MRI", "MERIS Validation"], ocr_status: "done" }},
        ],
      }};
    }},
    async paperBoard(paperKey: string) {{
      const delay = paperKey === "PAPER_SLOW" ? 260 : 15;
      await new Promise((r) => setTimeout(r, delay));
      const isSlow = paperKey === "PAPER_SLOW";
      return {{
        ok: true,
        paper_key: paperKey,
        title: isSlow ? "STALE_SLOW_PAPER_TITLE" : "WINNER_FAST_PAPER_TITLE",
        tier1_inventory: {{
          structure_tree: {{
            nodes: [
              {{ id: "sec-1", title: isSlow ? "STALE Slow Section 1" : "1. Introduction and Clinical Motivation with Very Long Academic Heading", page: 1, level: 1 }},
              {{ id: "sec-2", title: isSlow ? "STALE Slow Section 2" : "2. Multivariable MRI Regression Results and External Validation", page: 3, level: 1 }},
            ],
          }},
          figures: [{{ figure_id: "fig-1", label: "Figure 1", caption: "Representative hepatobiliary phase MRI", page: 2 }}],
        }},
      }};
    }},
    async annotationsList() {{ return {{ ok: true, annotations: [] }}; }},
    async nativeSearch() {{ return {{ ok: true, results: [] }}; }},
  }};

  const fakePlugin: any = {{
    settings: {{
      ...DEFAULT_SETTINGS,
      language: "zh",
      zotero_selected_collections: ["C1"],
    }},
    getClient: () => fakeClient,
    openPaperPdf: async () => {{}},
    openPaperSplitReading: async () => {{}},
    getLibraryCache: () => [
      {{ key: "PAPER_SLOW", title: "Slow Loading Legacy Study", authors: ["Old Author A", "Old Author B"], year: "2020", journal: "Old Journal", collections: ["HCC MRI"], ocr_status: "done" }},
      {{ key: "PAPER_FAST", title: "MERIS Fast Winning Paper Title", authors: ["Wei Zhang", "Lin Chen", "Kenji Tanaka", "Maria Garcia", "David Kim"], year: "2026", journal: "Radiology", journal_partition: "Q1 · 中科院1区", impact_factor: "15.2", collections: ["HCC MRI", "MERIS Validation"], ocr_status: "done" }},
    ],
    getBaseSnapshotCache: () => ({{
      seq: 1,
      updated_at: "2026-12-26T00:00:00Z",
      rows: {{
        PAPER_SLOW: {{ zotero_key: "PAPER_SLOW", title: "Slow Loading Legacy Study", first_author: "Old Author A", year: "2020", journal: "Old Journal", has_pdf: true, ocr_status: "done", collections: ["HCC MRI"] }},
        PAPER_FAST: {{ zotero_key: "PAPER_FAST", title: "MERIS Fast Winning Paper Title", first_author: "Wei Zhang", year: "2026", journal: "Radiology", has_pdf: true, ocr_status: "done", collections: ["HCC MRI"] }},
      }},
    }}),
  }};

  const fakeApp: any = {{
    plugins: {{ plugins: {{ paperforge: fakePlugin }} }},
    workspace: {{
      on: () => ({{}}),
      offref: () => {{}},
      getActiveFile: () => null,
      getLeavesOfType: () => [],
    }},
    vault: {{
      getAbstractFileByPath: () => null,
      adapter: {{ getResourcePath: (p: string) => p }},
    }},
    metadataCache: {{ getFileCache: () => null }},
  }};

  const view = new PaperForgeStatusView({{ app: fakeApp }} as any);
  (view as any).app = fakeApp;
  view.containerEl.style.cssText = "width:100%;height:100%;overflow-y:auto;box-sizing:border-box;";
  root.appendChild(view.containerEl);
  await view.onOpen();
  (window as any).__SIDEBAR_VIEW__ = view;
}};
""",
        encoding="utf-8",
    )

    node_shim = tmp_dir / "node_shim.ts"
    node_shim.write_text(
        """
export const promises = { readFile: async () => new Uint8Array(), writeFile: async () => {}, mkdir: async () => {} };
export function existsSync() { return false; }
export function readFileSync() { return ""; }
export function join(...p: string[]) { return p.filter(Boolean).join("/"); }
export function resolve(...p: string[]) { return p.filter(Boolean).join("/"); }
export function basename(p: string) { return String(p || "").split(/[\\\\/]/).pop() || ""; }
export function dirname(p: string) { const s = String(p || "").split(/[\\\\/]/); s.pop(); return s.join("/"); }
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
export default { promises, existsSync, readFileSync, join, resolve, basename, dirname, extname, sep, homedir, platform, tmpdir, arch, createHash, randomBytes, spawn, execFile };
""",
        encoding="utf-8",
    )

    out_bundle = tmp_dir / "bundle.js"
    esbuild_js = (PLUGIN_DIR / "node_modules" / "esbuild" / "lib" / "main.js").resolve().as_uri()
    build_script = tmp_dir / "build.mjs"
    build_script.write_text(
        f"""
import * as esbuild from {json.dumps(esbuild_js)};
const nodeBuiltins = new Set(["fs","path","os","crypto","http","https","net","tls","zlib","child_process","stream","url","util","events","buffer"]);
await esbuild.build({{
  entryPoints: [{json.dumps(str(entry_path))}],
  outfile: {json.dumps(str(out_bundle))},
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2020",
  alias: {{ obsidian: {json.dumps(str(shim_path))} }},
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
    html, body {{ margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: var(--background-primary); color: var(--text-normal); font-family: var(--font-interface); }}
    /* Authentic Obsidian app.css hostile defaults (catches double-checkmark & mask collisions in Chromium!) */
    input[type="checkbox"] {{ appearance: none; -webkit-appearance: none; border: 1px solid #bbb; border-radius: 4px; width: 16px; height: 16px; position: relative; }}
    input[type="checkbox"]:checked {{ background-color: var(--interactive-accent); border-color: var(--interactive-accent); }}
    input[type="checkbox"]:checked:after {{ content: ""; top: -1px; left: -1px; position: absolute; width: 16px; height: 16px; display: block; background-color: #fff; -webkit-mask-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'%3E%3Cpath fill='none' stroke='%23000' stroke-width='2' d='M2 6l3 3 5-6'/%3E%3C/svg%3E"); mask-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'%3E%3Cpath fill='none' stroke='%23000' stroke-width='2' d='M2 6l3 3 5-6'/%3E%3C/svg%3E"); }}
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


def main() -> int:
    from playwright.sync_api import sync_playwright

    tmp_dir = Path(tempfile.mkdtemp(prefix="pf-ui-chaos-"))
    failures: list[str] = []

    def check(cond: bool, msg: str) -> None:
        if cond:
            print(f"  [PASS] {msg}")
        else:
            print(f"  [FAIL] {msg}")
            failures.append(msg)

    try:
        harness = build_ui_bundle(tmp_dir)
        with sync_playwright() as p:
            if str(Path(__file__).resolve().parent) not in sys.path: sys.path.insert(0, str(Path(__file__).resolve().parent))
            from _pw_browser import launch_chromium; browser = launch_chromium(p, headless=True)
            page = browser.new_page(viewport={"width": 1180, "height": 800})
            console_errors: list[str] = []
            page.on("pageerror", lambda err: console_errors.append(f"pageerror: {err}"))
            page.on(
                "console",
                lambda m: console_errors.append(f"console.{m.type}: {m.text}")
                if m.type == "error"
                else None,
            )

            page.goto(harness.as_uri(), wait_until="load")

            # =====================================================================
            # SUITE 1: Literature Base 2,000-Row Torture
            # =====================================================================
            print("\n=== Suite 1: Literature Base (2,000 rows, Resize Drag, Progress Storm, Sort/Filter) ===")
            page.evaluate("() => window.__mountBase()")
            page.wait_for_timeout(200)

            base_init = page.evaluate(
                """() => {
                    const rows = document.querySelectorAll('tbody tr').length;
                    const resizers = document.querySelectorAll('.pf-base-col-resizer').length;
                    const scroller = document.querySelector('.pf-base-table-wrap') || document.querySelector('.pf-base-scroll') || document.querySelector('table')?.parentElement;
                    return { rows, resizers, hasScroller: !!scroller };
                }"""
            )
            print("  Base init:", json.dumps(base_init))
            check(base_init["rows"] >= 10, f"Base renders rows from 2,000-paper dataset without r.hasKey error (rows={base_init['rows']})")
            check(base_init["resizers"] >= 2, f"Base mounts column resizers (count={base_init['resizers']})")

            # 1a. Scroll deep + incremental TR reuse + 25 progressOnly ticks + full _renderBodyOnly rebuild + Obsidian checkbox & column alignment
            scroll_stab = page.evaluate(
                """async () => {
                    const scroller = document.querySelector('.pf-base-table-wrap') || document.querySelector('.pf-base-scroll') || document.querySelector('table')?.parentElement;
                    if (!scroller) return { ok: false };
                    scroller.scrollTop = 2400;
                    scroller.dispatchEvent(new Event('scroll'));
                    await new Promise(r => setTimeout(r, 40));
                    const before = scroller.scrollTop;
                    const midRow = scroller.querySelector('tbody tr.pf-base-row[data-virtual-slot]');
                    const midSlot = midRow ? midRow.getAttribute('data-virtual-slot') : null;
                    scroller.scrollTop = before + 96;
                    scroller.dispatchEvent(new Event('scroll'));
                    await new Promise(r => setTimeout(r, 40));
                    const midRowAfter = midSlot ? scroller.querySelector(`tbody tr.pf-base-row[data-virtual-slot="${midSlot}"]`) : null;
                    const trReused = Boolean(midRow && midRowAfter === midRow);
                    for (let i = 0; i < 25; i++) {
                        window.__FIRE_PROGRESS_TICK__(i);
                        await new Promise(r => setTimeout(r, 8));
                    }
                    const beforeRebuild = scroller.scrollTop;
                    window.__BASE_VIEW__?._renderBodyOnly?.();
                    await new Promise(r => setTimeout(r, 30));
                    const afterRebuild = scroller.scrollTop;
                    const cb = scroller.querySelector('tbody input[type="checkbox"]');
                    let cbAfterContent = 'missing';
                    if (cb) {
                        cb.checked = true;
                        cbAfterContent = getComputedStyle(cb, '::after').content;
                        cb.checked = false;
                    }
                    const rightAlignedCols = Array.from(document.querySelectorAll('.pf-base-table thead th:not(.pf-base-col-check)'))
                        .filter(th => getComputedStyle(th).textAlign === 'right').length;
                    return {
                        ok: true,
                        beforeRebuild,
                        afterRebuild,
                        drift: Math.abs(afterRebuild - beforeRebuild),
                        trReused,
                        cbAfterContent,
                        rightAlignedCols,
                    };
                }"""
            )
            check(
                scroll_stab.get("ok") and scroll_stab.get("drift", 999) <= 4 and scroll_stab.get("afterRebuild", 0) >= 2000,
                f"25 progressOnly ticks + full _renderBodyOnly rebuild preserve deep Base scrollTop ({scroll_stab})",
            )
            check(
                scroll_stab.get("trReused") is True,
                f"Incremental Base virtual scroll preserves visible TR DOM nodes (zero flicker) ({scroll_stab})",
            )
            check(
                scroll_stab.get("cbAfterContent") in ("none", ""),
                f"Obsidian app.css checkbox ::after SVG mask is suppressed (zero double checkmark; got {scroll_stab.get('cbAfterContent')!r})",
            )
            check(
                scroll_stab.get("rightAlignedCols") == 0,
                f"All Base data columns align left uniformly (rightAlignedCols={scroll_stab.get('rightAlignedCols')})",
            )

            # 1b. Real pointer drag on column resizer (+110px then release outside table)
            drag_res = page.evaluate(
                """() => {
                    const resizer = document.querySelector('.pf-base-col-resizer');
                    const th = resizer?.closest('th');
                    if (!resizer || !th) return { ok: false };
                    const w0 = Math.round(th.getBoundingClientRect().width);
                    const r = resizer.getBoundingClientRect();
                    const sx = r.left + r.width / 2;
                    const sy = r.top + r.height / 2;
                    resizer.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: sx, clientY: sy, pointerId: 1 }));
                    document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: sx + 110, clientY: sy, pointerId: 1 }));
                    document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: sx + 110, clientY: sy + 300, pointerId: 1 }));
                    const w1 = Math.round(th.getBoundingClientRect().width);
                    const stuckDrag = resizer.classList.contains('is-dragging');
                    // Now drag -400px to verify safe min-width clamping
                    const r2 = resizer.getBoundingClientRect();
                    resizer.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: r2.left, clientY: sy, pointerId: 2 }));
                    document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: r2.left - 400, clientY: sy, pointerId: 2 }));
                    document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: r2.left - 400, clientY: sy, pointerId: 2 }));
                    const w2 = Math.round(th.getBoundingClientRect().width);
                    const stuckDrag2 = resizer.classList.contains('is-dragging');
                    return { ok: true, w0, w1, w2, stuckDrag, stuckDrag2 };
                }"""
            )
            print("  Column resize drag:", json.dumps(drag_res))
            check(
                drag_res.get("ok")
                and drag_res["w1"] > drag_res["w0"] + 30
                and drag_res["w2"] >= 40
                and not drag_res["stuckDrag"]
                and not drag_res["stuckDrag2"],
                f"Column resize persists wider width, clamps safely on extreme shrink, zero stuck drag ({drag_res})",
            )

            # 1b-2. Verify IF / partition column never collapses below readable minimum
            if_col_w = page.evaluate(
                """() => {
                    const th = document.querySelector('.pf-base-th-impact_factor');
                    return th ? Math.round(th.getBoundingClientRect().width) : 0;
                }"""
            )
            check(
                if_col_w >= 108,
                f"IF / partition column width stays >= 108px (got {if_col_w}px)",
            )

            # 1c. Rapid column header sort clicks + search filter + checkbox toggle
            interact_res = page.evaluate(
                """async () => {
                    const ths = Array.from(document.querySelectorAll('thead th'));
                    for (let i = 1; i < Math.min(5, ths.length); i++) {
                        ths[i].click();
                        ths[i].click();
                    }
                    const searchInp = document.querySelector('input[type="search"], input.pf-filter-search, input[placeholder*="搜"], input[placeholder*="Filter"]');
                    if (searchInp) {
                        searchInp.value = '肝细胞癌';
                        searchInp.dispatchEvent(new Event('input', { bubbles: true }));
                        await new Promise(r => setTimeout(r, 120));
                    }
                    const rowsFiltered = document.querySelectorAll('tbody tr').length;
                    const countTextFiltered = (document.querySelector('.pf-base-count, .pf-base-status-count, .pf-filter-count')?.textContent || '').trim();
                    const firstChk = document.querySelector('tbody input[type="checkbox"]');
                    if (firstChk) firstChk.click();
                    const checkedCount = document.querySelectorAll('tbody input[type="checkbox"]:checked').length;
                    if (searchInp) {
                        searchInp.value = '';
                        searchInp.dispatchEvent(new Event('input', { bubbles: true }));
                        await new Promise(r => setTimeout(r, 120));
                    }
                    const rowsRestored = document.querySelectorAll('tbody tr').length;
                    const countTextRestored = (document.querySelector('.pf-base-count, .pf-base-status-count, .pf-filter-count')?.textContent || '').trim();
                    const rawTotal = window.__BASE_VIEW__?._lastRawItems?.length ?? 0;
                    return { rowsFiltered, countTextFiltered, checkedCount, rowsRestored, countTextRestored, rawTotal };
                }"""
            )
            print("  Base sort/filter/select:", json.dumps(interact_res))
            check(
                interact_res["rowsFiltered"] >= 1
                and interact_res["rowsRestored"] >= 10
                and interact_res["rowsRestored"] <= 120
                and interact_res["rawTotal"] == 2000,
                f"Base sort/filter/clear stays virtualized over 2,000 rows ({interact_res})",
            )

            # 1d. Dual floating organizer cards: physical separation gap, independent scroll preservation (zero jump-to-top), click-title collapse & expand/collapse-all
            org_res = page.evaluate(
                """async () => {
                    const projCard = document.querySelector('[data-pf-testid="org-card-projects"]');
                    const zotCard = document.querySelector('[data-pf-testid="org-card-zotero"]');
                    const projScroll = document.querySelector('[data-pf-testid="org-projects-scroll"]');
                    if (!projCard || !zotCard || !projScroll) return { ok: false, reason: 'missing_cards' };
                    const pRect = projCard.getBoundingClientRect();
                    const zRect = zotCard.getBoundingClientRect();
                    const cardGap = Math.round(zRect.top - pRect.bottom);
                    // Scroll project card down and click a lower folder; scrollTop MUST NOT reset to 0!
                    const canScroll = projScroll.scrollHeight > projScroll.clientHeight + 20;
                    let scrollBefore = 0;
                    let scrollAfter = 0;
                    if (canScroll) {
                        projScroll.scrollTop = 100;
                        scrollBefore = projScroll.scrollTop;
                        const targetBtn = document.querySelector('[data-pf-testid="org-folder-f_12"]');
                        if (targetBtn) targetBtn.click();
                        await new Promise(r => setTimeout(r, 60));
                        const nextScroll = document.querySelector('[data-pf-testid="org-projects-scroll"]');
                        scrollAfter = nextScroll ? nextScroll.scrollTop : -1;
                    }
                    // One-click collapse-all / expand-all on project tree
                    const toggleAll = document.querySelector('[data-pf-testid="org-projects-toggle-all"]');
                    let collapsedChildren = false;
                    let expandedChildren = false;
                    if (toggleAll) {
                        toggleAll.click();
                        await new Promise(r => setTimeout(r, 30));
                        collapsedChildren = !document.querySelector('[data-pf-testid="org-folder-f_2"]');
                        document.querySelector('[data-pf-testid="org-projects-toggle-all"]')?.click();
                        await new Promise(r => setTimeout(r, 30));
                        expandedChildren = !!document.querySelector('[data-pf-testid="org-folder-f_2"]');
                    }
                    // Click-title panel collapse
                    const headToggle = document.querySelector('[data-pf-testid="org-projects-panel-toggle"]');
                    let cardCollapsed = false;
                    if (headToggle) {
                        headToggle.click();
                        await new Promise(r => setTimeout(r, 30));
                        const pAfter = document.querySelector('[data-pf-testid="org-card-projects"]');
                        cardCollapsed = !!pAfter?.classList.contains('is-panel-collapsed')
                            && document.querySelector('[data-pf-testid="org-projects-panel-toggle"]')?.getAttribute('aria-expanded') === 'false';
                        document.querySelector('[data-pf-testid="org-projects-panel-toggle"]')?.click();
                    }
                    return {
                        ok: true,
                        cardGap,
                        canScroll,
                        scrollBefore,
                        scrollAfter,
                        scrollDrift: Math.abs(scrollAfter - scrollBefore),
                        collapsedChildren,
                        expandedChildren,
                        cardCollapsed,
                    };
                }"""
            )
            print("  Organizer floating cards:", json.dumps(org_res))
            check(
                org_res.get("ok")
                and org_res.get("cardGap", 0) >= 6
                and (not org_res.get("canScroll") or org_res.get("scrollDrift", 999) <= 2)
                and org_res.get("collapsedChildren")
                and org_res.get("expandedChildren")
                and org_res.get("cardCollapsed"),
                f"Organizer floating cards keep physical gap, preserve scrollTop on folder click, and support collapse-all + title collapse ({org_res})",
            )

            # 1e. Deep QA Chromium checks: projects sort, full-height DIV SidePeek scrim,
            #     table bottom dock clearance, left-aligned card headers, single-line project pills, 1440px zero scroll
            page.set_viewport_size({"width": 1440, "height": 800})
            page.evaluate("() => window.__mountBase()")
            page.wait_for_timeout(180)
            qa_res = page.evaluate(
                """async () => {
                    // Sort by projects header
                    const projTh = document.querySelector('th[data-pf-col="projects"]');
                    if (!projTh) return { ok: false, reason: 'missing_projects_th' };
                    projTh.click();
                    await new Promise(r => setTimeout(r, 40));
                    const ascFirstCell = (document.querySelector('tbody tr td.pf-base-cell-projects')?.textContent || '').trim();
                    document.querySelector('th[data-pf-col="projects"]')?.click();
                    await new Promise(r => setTimeout(r, 40));
                    const descFirstCell = (document.querySelector('tbody tr td.pf-base-cell-projects')?.textContent || '').trim();
                    // Sort back to ASC so top rows have project pills
                    document.querySelector('th[data-pf-col="projects"]')?.click();
                    await new Promise(r => setTimeout(r, 40));

                    // Single-line project pills
                    const pillHeights = Array.from(document.querySelectorAll('.pf-proj-tag')).slice(0, 10)
                        .map(el => Math.round(el.getBoundingClientRect().height));
                    const maxPillH = pillHeights.length ? Math.max(...pillHeights) : 0;

                    // Left-aligned sidebar card headers (Chromium 159 serializes flex-start as flow-start)
                    const toggles = Array.from(document.querySelectorAll('.pf-org-sidebar button.pf-org-card-toggle'));
                    const toggleJustify = toggles.map(el => getComputedStyle(el).justifyContent);
                    const allLeftAligned = toggles.length >= 2
                        && toggleJustify.every(v => v === 'flex-start' || v === 'flow-start' || v === 'start')
                        && toggles.every(el => {
                            const br = el.getBoundingClientRect();
                            const fc = el.firstElementChild?.getBoundingClientRect();
                            return !!fc && (fc.left - br.left) <= 10;
                        });

                    // Table bottom padding clears floating dock + 1440px zero horizontal scroll
                    const tableWrap = document.querySelector('.pf-base-table-wrap');
                    const padBottom = tableWrap ? parseFloat(getComputedStyle(tableWrap).paddingBottom || '0') : 0;
                    const tableOverflowX = tableWrap ? Math.max(0, tableWrap.scrollWidth - tableWrap.clientWidth) : 999;

                    // IF / 分区 width & zero-bleed + left-edge checkbox visible
                    const ifTh = document.querySelector('th[data-pf-col="impact_factor"]');
                    const ifThW = ifTh ? Math.round(ifTh.getBoundingClientRect().width) : 0;
                    let ifBleedCount = 0;
                    for (const td of Array.from(document.querySelectorAll('tbody tr td.pf-base-cell-impact_factor')).slice(0, 12)) {
                        const tdR = td.getBoundingClientRect();
                        const pill = td.querySelector('.pf-if-pill');
                        if (pill) {
                            const pR = pill.getBoundingClientRect();
                            if (pR.right > tdR.right + 1.5) ifBleedCount += 1;
                        }
                    }
                    const firstCb = document.querySelector('tbody tr td.pf-base-cell-check input[type="checkbox"]');
                    const cbClipped = Boolean(firstCb && tableWrap && firstCb.getBoundingClientRect().left < tableWrap.getBoundingClientRect().left - 1);

                    // Open SidePeek and verify DIV scrim spans full viewport height
                    const peekBtn = document.querySelector('tbody tr [data-pf-testid="base-row-peek"]');
                    peekBtn?.click();
                    await new Promise(r => setTimeout(r, 40));
                    const scrim = document.querySelector('.pf-kit-sidepeek-scrim');
                    const scrimTag = scrim ? scrim.tagName : '';
                    const scrimH = scrim ? Math.round(scrim.getBoundingClientRect().height) : 0;
                    scrim?.click();
                    await new Promise(r => setTimeout(r, 220));
                    const scrimClosed = !document.querySelector('.pf-kit-sidepeek-overlay');

                    return {
                        ok: true,
                        ascFirstCell,
                        descFirstCell,
                        maxPillH,
                        toggleJustify,
                        allLeftAligned,
                        padBottom,
                        tableOverflowX,
                        ifThW,
                        ifBleedCount,
                        cbClipped,
                        scrimTag,
                        scrimH,
                        scrimClosed,
                    };
                }"""
            )
            print("  Base Deep QA Chromium checks:", json.dumps(qa_res, ensure_ascii=False))
            check(
                qa_res.get("ok")
                and qa_res.get("ascFirstCell") not in ("", "—")
                and qa_res.get("descFirstCell") not in ("", "—")
                and qa_res.get("ascFirstCell") != qa_res.get("descFirstCell"),
                f"Projects column header sorts assigned values ASC/DESC with NULLS LAST ({qa_res})",
            )
            check(
                qa_res.get("scrimTag") == "DIV"
                and qa_res.get("scrimH", 0) >= 700
                and qa_res.get("scrimClosed"),
                f"SidePeek renders full-height presentation DIV scrim and dismisses cleanly ({qa_res})",
            )
            check(
                qa_res.get("padBottom", 0) >= 70
                and qa_res.get("allLeftAligned")
                and 16 <= qa_res.get("maxPillH", 0) <= 26
                and qa_res.get("tableOverflowX", 999) <= 2,
                f"Table bottom clears dock, sidebar card headers left-aligned, project pills single-line, 1440px zero horizontal scroll ({qa_res})",
            )
            check(
                qa_res.get("ifThW", 0) >= 108
                and qa_res.get("ifBleedCount", 99) == 0
                and not qa_res.get("cbClipped"),
                f"IF/分区 keeps >=108px width with zero cell bleed and unclipped left checkbox ({qa_res})",
            )
            page.set_viewport_size({"width": 1180, "height": 800})

            # =====================================================================
            # SUITE 2: Settings V2.1 6-Tab Torture (720px & 1180px, Ollama Keyless, Single-Box Model)
            # =====================================================================
            print("\n=== Suite 2: Settings V2.1 6-Tab Surface (720px & 1180px, Ollama Keyless, Model Selector) ===")
            page.evaluate("() => window.__mountSettings()")
            page.wait_for_timeout(150)

            for vw in [720, 1180]:
                page.set_viewport_size({"width": vw, "height": 800})
                page.wait_for_timeout(80)
                tab_geom = page.evaluate(
                    """() => {
                        const tabs = Array.from(document.querySelectorAll('[data-pf-v21-tab]'));
                        const rects = tabs.map(t => {
                            const r = t.getBoundingClientRect();
                            return { id: t.getAttribute('data-pf-v21-tab'), l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), b: Math.round(r.bottom) };
                        });
                        let overlaps = 0;
                        for (let i = 0; i < rects.length - 1; i++) {
                            if (rects[i].t === rects[i+1].t && rects[i].r > rects[i+1].l + 1) overlaps++;
                        }
                        const clipped = rects.filter(x => x.l < 0 || x.r > window.innerWidth + 1).length;
                        return { count: rects.length, overlaps, clipped };
                    }"""
                )
                check(tab_geom["count"] == 6 and tab_geom["overlaps"] == 0 and tab_geom["clipped"] == 0, f"Settings V2.1 {vw}px: all 6 tabs non-overlapping & unclipped ({tab_geom})")

            # Rapid 24-click tab storm across all 6 tabs
            tab_storm = page.evaluate(
                """async () => {
                    const tabs = ['overview', 'zotero', 'ocr_embed', 'reading_trans', 'fetch', 'kernel_storage'];
                    let emptyTabs = 0;
                    let overflowMax = 0;
                    for (let i = 0; i < 24; i++) {
                        const tab = tabs[i % tabs.length];
                        const btn = document.querySelector(`[data-pf-v21-tab="${tab}"]`);
                        btn?.click();
                        await new Promise(r => setTimeout(r, 25));
                        const body = document.querySelector('.pf-v21-tab-body');
                        if (!body || body.textContent.trim().length < 5) emptyTabs++;
                        const wrap = document.querySelector('.pf-v21-settings');
                        if (wrap) overflowMax = Math.max(overflowMax, Math.max(0, wrap.scrollWidth - wrap.clientWidth));
                    }
                    return { emptyTabs, overflowMax };
                }"""
            )
            check(tab_storm["emptyTabs"] == 0 and tab_storm["overflowMax"] <= 2, f"24-click 6-tab storm renders every tab with zero horizontal overflow ({tab_storm})")

            # Ollama keyless save + Single-box model fetch on reading_trans tab
            page.evaluate("() => window.__SETTINGS_SET_TAB__('reading_trans')")
            page.wait_for_timeout(150)
            ollama_res = page.evaluate(
                """async () => {
                    const providerSelect = document.querySelector('[data-pf-testid="v21-trans-provider-select"]');
                    const customBtn = document.querySelector('[data-pf-testid="v21-trans-provider-custom"]');
                    if (!providerSelect && !customBtn) return { foundCustomBtn: false };
                    if (providerSelect && providerSelect.tagName === 'SELECT') {
                        providerSelect.value = 'custom';
                        providerSelect.dispatchEvent(new Event('change', { bubbles: true }));
                    } else if (customBtn) {
                        customBtn.click();
                    }
                    await new Promise(r => setTimeout(r, 140));

                    // Set Base URL to local Ollama loopback endpoint
                    const urlInput = document.querySelector('[data-pf-testid="v21-trans-base-url"]')
                        || Array.from(document.querySelectorAll('.pf-v21-tab-body input[type="text"], .pf-v21-tab-body input[type="url"]'))
                            .find(el => /11434|base|url|http/i.test((el.placeholder || '') + (el.value || '')));
                    if (urlInput) {
                        urlInput.value = 'http://127.0.0.1:11434/v1';
                        urlInput.dispatchEvent(new Event('input', { bubbles: true }));
                        urlInput.dispatchEvent(new Event('change', { bubbles: true }));
                        await new Promise(r => setTimeout(r, 50));
                    }
                    // Click Fetch Models button
                    const fetchBtn = document.querySelector('[data-pf-testid="v21-trans-fetch-models"]');
                    if (fetchBtn) {
                        fetchBtn.click();
                        await new Promise(r => setTimeout(r, 150));
                    }
                    // Verify single-box model selector: inside the model row, only <select> is visible (NOT both <input> and <select>)
                    const modelSelect = document.querySelector('[data-pf-testid="v21-trans-model-select"]');
                    const modelRow = modelSelect?.parentElement;
                    const visibleModelInputs = modelRow
                        ? Array.from(modelRow.querySelectorAll('input[type="text"]')).filter(el => !el.hidden && getComputedStyle(el).display !== 'none').length
                        : 99;
                    const hasFetchedModel = !!(modelSelect && !modelSelect.hidden && Array.from(modelSelect.options).some(o => o.value === 'qwen2.5:14b'));
                    // Click Save with empty API key
                    const saveBtn = document.querySelector('[data-pf-testid="v21-trans-key-save"]')
                        || Array.from(document.querySelectorAll('.pf-v21-tab-body button')).find(b => /^(保存|Save)$/i.test((b.textContent || '').trim()));
                    const beforeSaves = window.__SETTINGS_HOST_SAVES__();
                    if (saveBtn) {
                        saveBtn.click();
                        await new Promise(r => setTimeout(r, 150));
                    }
                    const afterSaves = window.__SETTINGS_HOST_SAVES__();
                    const statusText = document.querySelector('.pf-v21-tab-body')?.textContent || '';
                    return {
                        foundCustomBtn: true,
                        hasFetchedModel,
                        visibleModelInputs,
                        savedWithoutKey: afterSaves > beforeSaves && /免密钥|Keyless/i.test(statusText),
                    };
                }"""
            )
            print("  Settings Ollama & Model Fetch:", json.dumps(ollama_res))
            check(ollama_res.get("foundCustomBtn") and ollama_res.get("hasFetchedModel"), f"Model fetch populates dropdown cleanly ({ollama_res})")
            check(ollama_res.get("visibleModelInputs", 99) == 0, f"Single-box model selector hides redundant text box after fetch ({ollama_res})")
            check(ollama_res.get("savedWithoutKey"), f"Keyless Ollama/Custom saves without requiring API key ({ollama_res})")

            # Fetch tab university deduplication check
            page.evaluate("() => window.__SETTINGS_SET_TAB__('fetch')")
            page.wait_for_timeout(180)
            fetch_dedup = page.evaluate(
                """() => {
                    const selects = Array.from(document.querySelectorAll('.pf-v21-tab-body select'));
                    const schoolSel = selects.find(s => Array.from(s.options).some(o => /浙江大学|ZJU/.test(o.textContent || '')));
                    if (!schoolSel) return { found: false };
                    const zjuMatches = Array.from(schoolSel.options).filter(o => /浙江大学|ZJU/.test(o.textContent || ''));
                    return { found: true, zjuCount: zjuMatches.length, labels: zjuMatches.map(o => o.textContent) };
                }"""
            )
            check(fetch_dedup.get("found") and fetch_dedup.get("zjuCount") == 1, f"Fetch university dropdown deduplicates multi-protocol ZJU entries ({fetch_dedup})")

            # =====================================================================
            # SUITE 3: Library & Companion Sidebar (Zotero Scope + Narrow 260px + Stale Race)
            # =====================================================================
            print("\n=== Suite 3: Library & Companion Sidebar (Zotero Scope + Narrow 260px + Paper Switch) ===")
            page.set_viewport_size({"width": 260, "height": 800})
            page.evaluate("() => window.__mountSidebar()")
            page.wait_for_timeout(250)

            lib_check = page.evaluate(
                """() => {
                    const hasLegacyZoteroTree = !!document.querySelector('[data-pf-testid="library-zotero-tree"]');
                    const hasRecent = !!document.querySelector('[data-pf-testid="library-recent-reading"]');
                    const overflowX = Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth);
                    return { hasLegacyZoteroTree, hasRecent, overflowX };
                }"""
            )
            print("  Library sidebar 260px:", json.dumps(lib_check))
            check(not lib_check["hasLegacyZoteroTree"] and lib_check["hasRecent"], f"Library sidebar omits redundant Zotero tree and shows compact Recent Reading ({lib_check})")
            check(lib_check["overflowX"] <= 2, f"Library sidebar at 260px has zero horizontal overflow (got {lib_check['overflowX']}px)")

            # Companion paper mode + out-of-order async paper switch race + narrow 260px check + lens tab rapid switching
            comp_check = page.evaluate(
                """async () => {
                    const v = window.__SIDEBAR_VIEW__;
                    const slowEntry = {
                        key: 'PAPER_SLOW',
                        title: 'Slow Loading Legacy Study',
                        authors: ['Old Author A', 'Old Author B'],
                        year: '2020',
                        journal: 'Old Journal',
                        ocr_status: 'done',
                    };
                    const fastEntry = {
                        key: 'PAPER_FAST',
                        title: 'MERIS Fast Winning Paper Title',
                        authors: ['Wei Zhang', 'Lin Chen', 'Kenji Tanaka', 'Maria Garcia', 'David Kim'],
                        year: '2026',
                        journal: 'Radiology',
                        journal_partition: 'Q1 · 中科院1区',
                        impact_factor: '15.2',
                        ocr_status: 'done',
                    };
                    // Trigger slow paper first via real _renderCurrentMode, then immediately switch to fast paper (out-of-order race!)
                    v._currentMode = 'paper';
                    v._currentPaperKey = 'PAPER_SLOW';
                    v._currentPaperEntry = slowEntry;
                    if (typeof v._renderCurrentMode === 'function') v._renderCurrentMode();
                    else { v._contentEl.empty(); v._renderPaperMode(); }
                    await new Promise(r => setTimeout(r, 20));
                    v._currentPaperKey = 'PAPER_FAST';
                    v._currentPaperEntry = fastEntry;
                    if (typeof v._renderCurrentMode === 'function') v._renderCurrentMode();
                    else { v._contentEl.empty(); v._renderPaperMode(); }
                    // Wait past slow paperBoard RPC (260ms) to confirm stale slow paper NEVER overwrites fast paper!
                    await new Promise(r => setTimeout(r, 340));

                    // Click through all lens tabs rapidly
                    const lensBtns = Array.from(document.querySelectorAll('.pf-lens-tab, .pf-companion-tab, [role="tab"]'));
                    for (let round = 0; round < 2; round++) {
                        for (const b of lensBtns) {
                            b.click();
                            await new Promise(r => setTimeout(r, 35));
                        }
                    }
                    // Click Outline tab specifically so we verify fast outline rendered and stale slow outline never leaked
                    const outlineTab = lensBtns.find(b => /大纲|Outline/i.test(b.textContent || ''));
                    if (outlineTab) {
                        outlineTab.click();
                        await new Promise(r => setTimeout(r, 60));
                    }
                    const overflowX = Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth);
                    const txt = document.body.textContent || '';
                    return {
                        lensCount: lensBtns.length,
                        hasTitle: txt.includes('MERIS Fast Winning Paper Title'),
                        hasAuthor: txt.includes('Wei Zhang'),
                        hasFastOutline: txt.includes('Introduction and Clinical Motivation'),
                        leakedSlow: txt.includes('STALE Slow Section') || txt.includes('Slow Loading Legacy Study'),
                        overflowX,
                    };
                }"""
            )
            print("  Companion sidebar 260px:", json.dumps(comp_check))
            check(
                comp_check["hasTitle"] and comp_check["hasAuthor"] and not comp_check["leakedSlow"],
                f"Companion sidebar renders fast paper & blocks stale slow RPC overwrite ({comp_check})",
            )
            check(comp_check["overflowX"] <= 2, f"Companion sidebar at 260px has zero horizontal overflow across all lens tabs (got {comp_check['overflowX']}px)")

            # =====================================================================
            # SUITE 4: Tab 6 Vault Health Visual Craft & Anti-Ugliness (Light/Dark x 1280/680)
            # =====================================================================
            print("\n=== Suite 4: Tab 6 Vault Health Visual Craft (Light + Dark, 1280px + 680px) ===")
            shot_dir_raw = os.environ.get("PF_VISUAL_SHOT_DIR", "").strip()
            shot_dir = Path(shot_dir_raw) if shot_dir_raw else None
            if shot_dir:
                shot_dir.mkdir(parents=True, exist_ok=True)

            for theme in ("light", "dark"):
                for vw in (1280, 680):
                    page.set_viewport_size({"width": vw, "height": 900})
                    page.evaluate(f"() => window.__mountTab6('{theme}')")
                    page.wait_for_timeout(120)

                    # Expand inline confirm strip on Tier 2 nested item, Tier 0 disclosure, and History log
                    page.evaluate(
                        """() => {
                            document.querySelector('[data-pf-testid="vault-health-archive-workspace.nested_same_name_dir"]')?.click();
                            const t0 = document.querySelector('.pf-vh-sub-disc');
                            if (t0) t0.open = true;
                            const hist = document.querySelector('[data-pf-testid="vault-health-history"]');
                            if (hist && !hist.open) hist.querySelector('summary')?.click();
                        }"""
                    )
                    page.wait_for_timeout(180)

                    craft = page.evaluate(
                        """() => {
                            const section = document.querySelector('.pf-vh-section');
                            if (!section) return { ok: false, reason: 'missing_section' };
                            const group = section.querySelector('.pf-vh-group');
                            const nestedCardCount = group ? group.querySelectorAll('.pf-vh-card').length : 99;
                            const confirmVisible = !!section.querySelector('[data-pf-testid="vault-health-confirm-workspace.nested_same_name_dir"]');
                            const undoBtn = section.querySelector('[data-pf-testid="vault-health-undo-ev-batch-1"]');
                            const undoText = undoBtn ? (undoBtn.textContent || '').trim() : '';

                            let stripeViolations = [];
                            let smallTextViolations = [];
                            let tinyBtnViolations = [];
                            let iconAlignViolations = [];

                            const isVisible = (el) => {
                                const cs = getComputedStyle(el);
                                if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
                                const r = el.getBoundingClientRect();
                                return r.width > 0 && r.height > 0;
                            };

                            for (const el of Array.from(section.querySelectorAll('*'))) {
                                if (!isVisible(el)) continue;
                                const cs = getComputedStyle(el);
                                const blw = parseFloat(cs.borderLeftWidth || '0');
                                if (blw >= 3) {
                                    stripeViolations.push(`${el.tagName}.${el.className}: borderLeftWidth=${blw}px`);
                                }
                                // Check direct text-bearing elements for >= 12px Chinese readability floor
                                const hasDirectText = Array.from(el.childNodes).some(
                                    (n) => n.nodeType === Node.TEXT_NODE && (n.textContent || '').trim().length > 0
                                );
                                if (hasDirectText) {
                                    const fs = parseFloat(cs.fontSize || '0');
                                    if (fs < 12) {
                                        smallTextViolations.push(`${el.tagName}.${el.className}: fontSize=${fs}px`);
                                    }
                                }
                            }

                            for (const btn of Array.from(section.querySelectorAll('button'))) {
                                if (!isVisible(btn)) continue;
                                const r = btn.getBoundingClientRect();
                                if (r.height < 24 || r.width < 36) {
                                    tinyBtnViolations.push(`${(btn.textContent || '').trim()}: ${Math.round(r.width)}x${Math.round(r.height)}`);
                                }
                            }

                            for (const lead of Array.from(section.querySelectorAll('.pf-vh-row-lead'))) {
                                if (!isVisible(lead)) continue;
                                const icon = lead.querySelector('.pf-vh-row-icon');
                                const copy = lead.querySelector('.pf-vh-row-copy');
                                if (icon && copy) {
                                    const ir = icon.getBoundingClientRect();
                                    const cr = copy.getBoundingClientRect();
                                    if (!(ir.left < cr.left)) {
                                        iconAlignViolations.push(`icon.left=${Math.round(ir.left)} copy.left=${Math.round(cr.left)}`);
                                    }
                                }
                            }

                            const docOverflow = section.scrollWidth > section.clientWidth + 1 ||
                                document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
                            const secScrollW = section.scrollWidth;
                            const secClientW = section.clientWidth;

                            return {
                                ok: true,
                                nestedCardCount,
                                confirmVisible,
                                undoText,
                                stripeViolations,
                                smallTextViolations,
                                tinyBtnViolations,
                                iconAlignViolations,
                                docOverflow,
                                secScrollW,
                                secClientW,
                            };
                        }"""
                    )
                    tag = f"Tab6[{theme}@{vw}px]"
                    check(
                        craft.get("ok") and craft.get("confirmVisible") and craft.get("undoText") == "放回原处",
                        f"{tag}: inline confirm strip & history「放回原处」button rendered ({craft.get('confirmVisible')}, {craft.get('undoText')!r})",
                    )
                    check(
                        craft.get("nestedCardCount") == 0,
                        f"{tag}: zero nested .pf-vh-card boxes inside .pf-vh-group (count={craft.get('nestedCardCount')})",
                    )
                    check(
                        len(craft.get("stripeViolations", ["err"])) == 0,
                        f"{tag}: zero border-left >= 3px accent stripes ({craft.get('stripeViolations')})",
                    )
                    check(
                        len(craft.get("smallTextViolations", ["err"])) == 0,
                        f"{tag}: Chinese readability floor fontSize >= 12px ({craft.get('smallTextViolations')})",
                    )
                    check(
                        not craft.get("docOverflow", True),
                        f"{tag}: zero horizontal overflow (section {craft.get('secScrollW')}/{craft.get('secClientW')})",
                    )
                    check(
                        len(craft.get("tinyBtnViolations", ["err"])) == 0,
                        f"{tag}: zero clipped/tiny buttons >= 36x24px ({craft.get('tinyBtnViolations')})",
                    )
                    if vw == 680:
                        check(
                            len(craft.get("iconAlignViolations", ["err"])) == 0,
                            f"{tag}: row icon aligned strictly left of copy ({craft.get('iconAlignViolations')})",
                        )

                    if shot_dir and vw == 1280:
                        shot_path = shot_dir / f"tab6_{theme}.png"
                        page.screenshot(path=str(shot_path), full_page=True)
                        print(f"  Saved screenshot: {shot_path}")

            check(len(console_errors) == 0, f"Zero console/page errors across Base, Settings, Sidebar & Tab6 suites (got {console_errors})")
            browser.close()
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

    print("\n" + "=" * 60)
    if failures:
        print(f"BASE / SETTINGS / SIDEBAR CHAOS FAILED ({len(failures)} issues):")
        for f in failures:
            print(f"  - {f}")
        return 1
    print("ALL 4 BASE / SETTINGS / SIDEBAR / TAB 6 CHAOS SUITES PASSED 100%!")
    return 0


if __name__ == "__main__":
    sys.exit(main())
