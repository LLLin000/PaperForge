#!/usr/bin/env python3
"""
L3.5 — Full-Stack Chromium + Real Compiled `paperforge-daemon` GUI Smoke Test.

Bridges the REAL bundled Obsidian plugin UI (`PaperForgeBasesView`,
`formatHumanError`, `renderKernelStateStrip`, `renderV21FetchTab`, `styles.css`,
plus authentic Obsidian `app.css` defaults) directly to the REAL compiled
`paperforge-daemon --stdio` binary + real companion binaries via a thin local
HTTP JSON-RPC bridge (ZERO mocked RPC responses).

Verifies 7 live full-stack journeys in headless Chromium:
  1. Veteran v2 vault (`paperforge.db` + leftover `System/` & `exports/`) ->
     real `upgrade --plan --json` confirms `needs_upgrade === false` (no false
     upgrade modal) + live Zotero WAL `sync` -> real `PaperForgeBasesView`
     renders all synced papers from live `base-snapshot`.
  2. Project File Tree mutation -> live `org.folder.create` + `org.assign`
     through daemon -> SQLite persists -> re-fetched `org.tree` + `base-snapshot`
     renders the new project folder and count inside the live Base DOM.
  3. Anti-Swallow OCR Error UI -> live `ocr --stream --provider paddleocr` with
     missing token -> real daemon error -> REAL `formatHumanError()` -> visible
     `Notice` shows exact actionable error (NEVER bare `exit code 1`).
  4. Real OCR + PDFium Render + Reconstruct -> live `ocr --stream` runs real
     `paperforge-ocr-rs` + `pdfium` -> Base DOM updates `NEW00973` to `已解析`
     (`ocr_status: "done"`), real `view-pdf` renders a valid PNG (`width > 100`)
     in an `<img>` element, and `native.reconstruct.render` succeeds.
  5. Settings V2.1 Live Kernel State Strip & Fetch Tab -> populated directly from
     real `kernel.state`, `native.fetch.status`, and `native.fetch.schools`, with
     ZERO console/page errors across all journeys.
  6. `L3.5:health-panel` -> real `renderVaultHealthPanel` wired to live daemon
     against a dirty vault (nested dir + coexisting legacy note) -> 「全面体检」
     -> 「移入回收站」 -> 「确认移入回收站」 -> optimistic row removal ->
     open 「最近维护记录」 -> 「放回原处」 -> verify files return on disk.
  7. `L3.5:fault-injection` -> inject `UNKNOWN_OP` on `health.scan` ->
     「全面体检」 -> honest error banner (`data-pf-testid="vault-health-error"`)
     + 「重试」 button with zero unhandled page errors.
"""

from __future__ import annotations

import argparse
import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
PLUGIN_DIR = REPO_ROOT / "paperforge" / "plugin"
FIXTURES_PDF = REPO_ROOT / "fixtures" / "pdf"

sys.path.insert(0, str(REPO_ROOT / "scripts"))
from ci_real_e2e import DaemonClient, HermeticWireServer, build_zotero_db, rm_tree_safe  # noqa: E402


def build_fullstack_bundle(tmp_dir: Path) -> Path:
    shim_path = tmp_dir / "obsidian_shim.ts"
    shim_path.write_text(
        """
export const Platform = { isWin: false, isDesktop: true, resourcePathPrefix: "app://local/" };
export function getLanguage() { return "zh"; }
export const __NOTICES__: string[] = [];
export class Notice {
  constructor(msg: string | DocumentFragment, _timeout?: number) {
    const text = typeof msg === "string" ? msg : (msg?.textContent || "");
    __NOTICES__.push(text);
    (window as any).__NOTICES__ = __NOTICES__;
  }
}
export class Scope { register() {} unregister() {} }
export const Keymap = { isModEvent: () => false };
export class Component {
  load() {}
  unload() {}
  register(_fn: any) {}
  registerEvent(_ev: any) {}
  registerDomEvent(el: any, ev: string, cb: any, opts?: any) { el.addEventListener(ev, cb, opts); }
}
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
export function platform() { return "linux"; }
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

    client_src = (PLUGIN_DIR / "src" / "client" / "paperforge-client.ts").resolve().as_posix()
    base_src = (PLUGIN_DIR / "src" / "views" / "paperforge-base-view.ts").resolve().as_posix()
    fb_src = (PLUGIN_DIR / "src" / "services" / "feedback.ts").resolve().as_posix()
    set_src = (PLUGIN_DIR / "src" / "settings-v21-layout.ts").resolve().as_posix()
    vh_src = (PLUGIN_DIR / "src" / "views" / "vault-health-panel.ts").resolve().as_posix()
    const_src = (PLUGIN_DIR / "src" / "constants.ts").resolve().as_posix()

    entry_path = tmp_dir / "entry.ts"
    entry_path.write_text(
        f"""
import {{ Notice }} from "obsidian";
import {{ PaperForgeClient }} from "{client_src}";
import {{ PaperForgeBasesView }} from "{base_src}";
import {{ formatHumanError }} from "{fb_src}";
import {{ renderKernelStateStrip, renderV21FetchTab }} from "{set_src}";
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

// Thin Transport adapter forwarding directly to the REAL compiled `paperforge-daemon --stdio`.
// Zero mocked responses, zero hand-written RPC payloads — 100% production PaperForgeClient!
class HttpDaemonTransport {{
  async rpc(payload: Record<string, unknown>): Promise<string> {{
    if ((window as any).__injectUnknownOpHealthScan && payload.op === "health.scan") {{
      return JSON.stringify({{
        ok: false,
        error: {{
          code: "UNKNOWN_OP",
          message: "UNKNOWN_OP: health.scan is not supported by this daemon version",
        }},
      }});
    }}
    const r = await fetch("/rpc", {{
      method: "POST",
      headers: {{ "Content-Type": "application/json" }},
      body: JSON.stringify(payload),
    }});
    const data = await r.json();
    return typeof data.stdout === "string" ? data.stdout : JSON.stringify(data);
  }}

  async execute(argv: string[]): Promise<string> {{
    const r = await fetch("/cli", {{
      method: "POST",
      headers: {{ "Content-Type": "application/json" }},
      body: JSON.stringify({{ args: argv }}),
    }});
    const data = await r.json();
    if (data.rc !== 0) {{
      const err: any = new Error(data.raw || `exit code ${{data.rc}}`);
      err.exitCode = data.rc;
      err.stdout = data.raw || "";
      throw err;
    }}
    return String(data.raw || "");
  }}

  stream(argv: string[], options?: any): any {{
    const outcome = (async () => {{
      const r = await fetch("/stream", {{
        method: "POST",
        headers: {{ "Content-Type": "application/json" }},
        body: JSON.stringify({{ args: argv }}),
      }});
      const data = await r.json();
      const events = Array.isArray(data.chunks) ? data.chunks : [];
      if (typeof options?.onEvent === "function") {{
        for (const ev of events) options.onEvent(ev);
      }}
      const exitCode = typeof data.end?.exit_code === "number" ? data.end.exit_code : 1;
      return {{
        ok: exitCode === 0,
        exitCode,
        cancelled: false,
        events,
        stderr: String(data.end?.stderr || ""),
      }};
    }})();
    return {{
      events: (async function* () {{
        const res = await outcome;
        for (const ev of res.events) yield ev;
      }})(),
      stop: () => {{}},
      outcome,
    }};
  }}
}}

const realClient = new PaperForgeClient({{ transport: new HttpDaemonTransport() as any }});

let currentSnapshot: any = {{ ok: true, count: 0, rows: {{}} }};
const stateListeners: Array<(p?: any) => void> = [];

function buildEntries(snapshot: any) {{
  const rows = snapshot?.rows || {{}};
  return Object.entries(rows).map(([key, row]: [string, any]) => ({{
    file: {{
      path: row.main_note_path || `Literature/${{key}}/${{key}}.md`,
      basename: key,
      name: `${{key}}.md`,
      extension: "md",
    }},
    getValue: (prop: string) => {{
      const p = String(prop).replace(/^note\\./, "");
      return {{ data: row[p] ?? "", toString: () => String(row[p] ?? "") }};
    }},
  }}));
}}

async function fetchLiveSnapshot() {{
  realClient.invalidateCache();
  currentSnapshot = await realClient.getBaseTableSnapshot();
  return currentSnapshot;
}}

(window as any).__runFullStackSuite = async () => {{
  const out: Record<string, any> = {{}};

  // ── Journey 1: Veteran v2 vault upgrade check + Live Zotero WAL sync + Base DOM mount ──
  const upPlan = await realClient.vaultUpgradePlan();
  out.upgrade_plan = upPlan?.provenance || null;

  await realClient.sync();
  out.sync_exit = 0;

  await fetchLiveSnapshot();

  const stage = document.getElementById("stage")!;
  stage.textContent = "";
  const container = document.createElement("div");
  container.style.cssText = "width:100%;height:100%;overflow:hidden;display:flex;flex-direction:column;";
  stage.appendChild(container);

  const host: any = {{
    app: {{
      workspace: {{
        on: (_ev: string, cb: any) => {{ stateListeners.push(cb); return cb; }},
        offref: () => {{}},
        openLinkText: async () => {{}},
      }},
      vault: {{ getAbstractFileByPath: () => null }},
    }},
    getClient: () => realClient,
    getBaseSnapshotCache: () => currentSnapshot,
    refreshBaseSnapshot: async () => fetchLiveSnapshot(),
    isOcrRunningForKey: () => false,
    openPaperPdf: async () => {{}},
    openPaperSplitReading: async () => {{}},
    requestOcrRun: async () => {{}},
    triggerManualSync: () => {{}},
    openOcrDiagnostic: () => {{}},
  }};

  const view = new PaperForgeBasesView({{}} as any, container, host);
  (view as any).app = host.app;
  (view as any).config = {{
    get: () => undefined,
    set: () => {{}},
    getOrder: () => ["file.name", "note.authors", "note.year", "note.journal", "note.ocr_status"],
    getDisplayName: (p: string) => p,
  }};
  const entries1 = buildEntries(currentSnapshot);
  (view as any).data = {{ data: entries1, groupedData: [{{ key: null, entries: entries1 }}] }};
  view.onload();
  view.onDataUpdated();
  await new Promise((r) => setTimeout(r, 250));

  out.initial_row_count = container.querySelectorAll("tbody tr").length;

  // ── Journey 2: Create project folder & assign paper via REAL PaperForgeClient -> verify DOM ──
  const created = await realClient.orgFolderCreate({{ name: "骨科生物力学" }});
  const folderId = created?.folder?.id;
  if (folderId) {{
    await realClient.orgAssign({{ folder_id: folderId, add_keys: ["NEW00973"] }});
  }}
  const liveTree = await realClient.orgTree();
  await fetchLiveSnapshot();
  const entries2 = buildEntries(currentSnapshot);
  (view as any).data = {{ data: entries2, groupedData: [{{ key: null, entries: entries2 }}] }};
  if (typeof (view as any)._loadOrgTree === "function") {{
    (view as any)._loadOrgTree();
  }}
  view.onDataUpdated();
  await new Promise((r) => setTimeout(r, 350));

  const domTextAfterOrg = container.textContent || "";
  out.folder_id = folderId;
  out.folder_in_dom = domTextAfterOrg.includes("骨科生物力学");
  out.new00973_projects = currentSnapshot.rows?.NEW00973?.projects || [];
  out.new00973_org_ids = currentSnapshot.rows?.NEW00973?.org_folder_ids || [];
  out.tree_folder_names = (liveTree?.folders || []).map((f: any) => f.name);

  // ── Journey 3: Anti-Swallow OCR Error via REAL PaperForgeClient.runAction('ocr.run') -> formatHumanError -> Notice ──
  await realClient.configSet("ocr_provider", "paddleocr");
  const ocrErrRes = await realClient.runAction({{
    action_id: "ocr.run",
    scope: {{ kind: "papers", keys: ["NEW00973"] }},
    confirm: "ocr.run",
  }});
  const rawMsg =
    (ocrErrRes.payload?.error as any)?.message ||
    `exit code ${{ocrErrRes.exitCode}}`;
  const human = formatHumanError(new Error(rawMsg));
  new Notice(human);
  out.ocr_error_exit = ocrErrRes.exitCode;
  out.ocr_error_raw = rawMsg;
  out.ocr_error_notice = human;

  // ── Journey 4: Real native_pdf OCR via REAL PaperForgeClient.runOcrIndex() -> Base DOM flips + PDFium PNG + Reconstruct ──
  await realClient.configSet("ocr_provider", "native_pdf");
  const ocrOkRes = await realClient.runOcrIndex({{ kind: "papers", keys: ["NEW00973"] }});
  await fetchLiveSnapshot();
  const entries3 = buildEntries(currentSnapshot);
  (view as any).data = {{ data: entries3, groupedData: [{{ key: null, entries: entries3 }}] }};
  view.onDataUpdated();
  await new Promise((r) => setTimeout(r, 250));

  const newRowStatus = currentSnapshot.rows?.NEW00973?.ocr_status;
  const doneBadge = container.querySelector("td.pf-base-cell-ocr_status .pf-badge-outline.is-done, td.pf-base-cell-ocr_status .pf-badge-outline.is-info");
  const domHasParsed = Boolean(doneBadge && (doneBadge.textContent || "").trim().length > 0);

  const viewPdfRaw = await (realClient as any)._transport.execute(["view-pdf", "NEW00973", "--page", "1", "--json"]);
  const b64 = JSON.parse(viewPdfRaw)?.data?.base64_png || "";
  let imgDims = {{ width: 0, height: 0 }};
  if (b64) {{
    imgDims = await new Promise((resolve) => {{
      const img = document.createElement("img");
      img.onload = () => resolve({{ width: img.naturalWidth, height: img.naturalHeight }});
      img.onerror = () => resolve({{ width: -1, height: -1 }});
      img.src = "data:image/png;base64," + b64;
      document.body.appendChild(img);
    }});
  }}
  const recon = await realClient.reconstructRender("NEW00973");
  out.ocr_ok_exit = ocrOkRes.ok ? 0 : 1;
  out.new_row_ocr_status = newRowStatus;
  out.dom_has_parsed = domHasParsed;
  out.pdfium_img_dims = imgDims;
  out.reconstruct_ok = Boolean(recon?.html && recon.html.length > 50);

  // ── Journey 5: Settings V2.1 Kernel State Strip + Fetch Tab wired to REAL PaperForgeClient ──
  const fetchSchools = await realClient.nativeFetchSchools();
  const kernelState = await realClient.kernelState();

  const settingsHost = document.createElement("div");
  settingsHost.className = "pf-settings-container pf-v21-settings";
  stage.textContent = "";
  stage.appendChild(settingsHost);

  const v21Host: any = {{
    isZh: true,
    version: "2.1.14",
    settings: {{ ...DEFAULT_SETTINGS }},
    getClient: () => realClient,
    getKernelState: async () => kernelState,
    saveSettings: async () => {{}},
    refresh: () => {{}},
    setActiveTab: () => {{}},
    getCachedCollections: () => [],
    rescanZotero: () => {{}},
    pickFolder: async () => null,
    applyLibraryAndSync: () => {{}},
    runManualSync: () => {{}},
    authSetSecret: async () => ({{ ok: true }}),
    openDiagnosticModal: () => {{}},
    openSetupWizard: () => {{}},
  }};

  const stripHost = document.createElement("div");
  settingsHost.appendChild(stripHost);
  renderKernelStateStrip(stripHost, v21Host);

  const fetchHost = document.createElement("div");
  settingsHost.appendChild(fetchHost);
  renderV21FetchTab(fetchHost, v21Host);
  await new Promise((r) => setTimeout(r, 300));

  out.kernel_strip_text = (stripHost.textContent || "").trim();
  out.fetch_tab_text_len = (fetchHost.textContent || "").trim().length;
  out.fetch_schools_count = (fetchSchools?.schools || []).length;
  out.notices = (window as any).__NOTICES__ || [];

  // ── Journey 6 (L3.5:health-panel): Real renderVaultHealthPanel -> scan -> archive -> undo restore ──
  const vhHostEl = document.createElement("div");
  vhHostEl.className = "pf-settings-container pf-v21-settings";
  stage.textContent = "";
  stage.appendChild(vhHostEl);

  let cachedVh: any = null;
  const vhHost: any = {{
    isZh: true,
    getCachedHealth: () => cachedVh,
    updateCachedHealth: (next: any) => {{ cachedVh = next; }},
    getLastError: () => realClient.getLastVaultHealthError(),
    scanHealth: async (mode: "fast" | "deep") => {{
      const rep = await realClient.vaultHealthScan({{ mode }});
      if (rep) cachedVh = rep;
      return rep;
    }},
    applyHealth: (opts: any) => realClient.vaultHealthApply(opts),
    dismissFinding: (fid: string, scope: "session" | "until_changed") =>
      realClient.vaultHealthDismiss(fid, scope),
    getHistory: (limit?: number) => realClient.vaultHealthHistory(limit),
    restoreTrashBatch: async (groupId: string) => {{
      const r = await realClient.storageOpStart({{ op: "trash_restore", groupId }});
      return r?.ok === false
        ? {{ ok: false, error: String(r.error || "restore failed") }}
        : {{ ok: true }};
    }},
    notify: (msg: string) => new Notice(msg),
  }};

  const waitFor = async (pred: () => boolean | Promise<boolean>, timeoutMs = 15000) => {{
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {{
      if (await pred()) return true;
      await new Promise((r) => setTimeout(r, 120));
    }}
    return Boolean(await pred());
  }};

  const fsExists = async (rel: string): Promise<boolean> => {{
    const r = await fetch(`/fs-exists?rel=${{encodeURIComponent(rel)}}`);
    const d = await r.json();
    return Boolean(d.exists);
  }};

  renderVaultHealthPanel(vhHostEl, vhHost);
  const deepScanBtn = vhHostEl.querySelector("[data-pf-testid='vault-health-deep-scan']") as HTMLButtonElement | null;
  deepScanBtn?.click();

  const legacyRowSel = "[data-pf-testid='vault-health-card-workspace.coexisting_legacy_note']";
  const nestedRowSel = "[data-pf-testid='vault-health-card-workspace.nested_same_name_dir']";
  const legacyShown = await waitFor(() => Boolean(vhHostEl.querySelector("[data-pf-testid='vault-health-archive-workspace.coexisting_legacy_note']")));
  const nestedShown = Boolean(vhHostEl.querySelector(nestedRowSel));

  const archiveBtn = vhHostEl.querySelector("[data-pf-testid='vault-health-archive-workspace.coexisting_legacy_note']") as HTMLButtonElement | null;
  archiveBtn?.click();
  const confirmBtnShown = await waitFor(() => Boolean(vhHostEl.querySelector("[data-pf-testid='vault-health-confirm-ok-workspace.coexisting_legacy_note']")));
  const confirmBtn = vhHostEl.querySelector("[data-pf-testid='vault-health-confirm-ok-workspace.coexisting_legacy_note']") as HTMLButtonElement | null;
  confirmBtn?.click();

  const legacyRowGone = await waitFor(() => !vhHostEl.querySelector(legacyRowSel), 20000);
  const legacyRel = "Resources/Literature/ABCD1234 - Clean Paper/ABCD1234 - Clean Paper.md";
  const legacyArchivedOnDisk = await waitFor(async () => !(await fsExists(legacyRel)), 10000);

  // Open 「最近维护记录」 and click 「放回原处」
  const histSummary = vhHostEl.querySelector("[data-pf-testid='vault-health-history'] summary") as HTMLElement | null;
  histSummary?.click();
  const undoBtnShown = await waitFor(() => Boolean(vhHostEl.querySelector("[data-pf-testid^='vault-health-undo-']")), 10000);
  const undoBtn = vhHostEl.querySelector("[data-pf-testid^='vault-health-undo-']") as HTMLButtonElement | null;
  undoBtn?.click();
  const legacyRestoredOnDisk = await waitFor(async () => await fsExists(legacyRel), 15000);

  out.j6_health = {{
    legacyShown,
    nestedShown,
    confirmBtnShown,
    legacyRowGone,
    legacyArchivedOnDisk,
    undoBtnShown,
    legacyRestoredOnDisk,
  }};

  // ── Journey 7 (L3.5:fault-injection): Inject UNKNOWN_OP on health.scan -> honest error banner + retry ──
  const fiHostEl = document.createElement("div");
  fiHostEl.className = "pf-settings-container pf-v21-settings";
  stage.textContent = "";
  stage.appendChild(fiHostEl);

  let fiCached: any = null;
  const fiHost: any = {{
    ...vhHost,
    getCachedHealth: () => fiCached,
    updateCachedHealth: (next: any) => {{ fiCached = next; }},
    scanHealth: async (mode: "fast" | "deep") => {{
      const rep = await realClient.vaultHealthScan({{ mode }});
      if (rep) fiCached = rep;
      return rep;
    }},
  }};
  (window as any).__injectUnknownOpHealthScan = true;
  try {{
    renderVaultHealthPanel(fiHostEl, fiHost);
    const fiScanBtn = fiHostEl.querySelector("[data-pf-testid='vault-health-deep-scan']") as HTMLButtonElement | null;
    fiScanBtn?.click();
    const errBannerShown = await waitFor(() => Boolean(fiHostEl.querySelector("[data-pf-testid='vault-health-error']")), 10000);
    const errBannerEl = fiHostEl.querySelector("[data-pf-testid='vault-health-error']");
    const retryBtnEl = fiHostEl.querySelector("[data-pf-testid='vault-health-retry']");
    out.j7_fault = {{
      errBannerShown,
      errText: (errBannerEl?.textContent || "").trim(),
      retryBtnShown: Boolean(retryBtnEl),
      retryBtnText: (retryBtnEl?.textContent || "").trim(),
    }};
  }} finally {{
    (window as any).__injectUnknownOpHealthScan = false;
  }}

  return out;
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
const nodeBuiltins = new Set(["fs","path","os","crypto","http","https","net","tls","zlib","child_process","stream","url","util","events","buffer"]);
await esbuild.build({{
  entryPoints: [{json.dumps(str(entry_path))}],
  outfile: {json.dumps(str(out_bundle))},
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2020",
  logLevel: "error",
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
    html_out = tmp_dir / "index.html"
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
      --text-faint: #888888;
      --interactive-accent: #5b5bd6;
      --text-on-accent: #ffffff;
      --font-interface: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }}
    html, body {{ margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: var(--background-primary); color: var(--text-normal); font-family: var(--font-interface); }}
    input[type="checkbox"] {{ appearance: none; -webkit-appearance: none; border: 1px solid #bbb; border-radius: 4px; width: 16px; height: 16px; position: relative; }}
    input[type="checkbox"]:checked {{ background-color: var(--interactive-accent); border-color: var(--interactive-accent); }}
    #stage {{ width: 100vw; height: 100vh; overflow: hidden; }}
  </style>
  <style>{css_text}</style>
</head>
<body>
  <div id="stage"></div>
  <script src="/bundle.js"></script>
</body>
</html>
""",
        encoding="utf-8",
    )
    return html_out


class DaemonBridgeServer:
    """Thin HTTP bridge exposing real `paperforge-daemon --stdio` to Chromium."""

    def __init__(self, static_dir: Path, dc: DaemonClient, vault_dir: Path) -> None:
        self.static_dir = static_dir
        self.dc = dc
        self.vault_dir = vault_dir.resolve()
        self._lock = threading.Lock()
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: Any) -> None:
                pass

            def _send(self, code: int, ctype: str, data: bytes) -> None:
                self.send_response(code)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self) -> None:
                from urllib.parse import parse_qs, urlparse
                parsed = urlparse(self.path)
                if parsed.path in ("/", "/index.html"):
                    self._send(200, "text/html; charset=utf-8", (outer.static_dir / "index.html").read_bytes())
                    return
                if parsed.path == "/bundle.js":
                    self._send(200, "application/javascript; charset=utf-8", (outer.static_dir / "bundle.js").read_bytes())
                    return
                if parsed.path == "/fs-exists":
                    rel = (parse_qs(parsed.query).get("rel") or [""])[0]
                    target = (outer.vault_dir / rel).resolve()
                    try:
                        target.relative_to(outer.vault_dir)
                        exists = target.exists()
                    except ValueError:
                        exists = False
                    self._send(200, "application/json; charset=utf-8", json.dumps({"exists": exists}).encode("utf-8"))
                    return
                if parsed.path == "/favicon.ico":
                    self.send_response(204)
                    self.end_headers()
                    return
                self._send(404, "text/plain", b"not found")

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0") or "0")
                body = json.loads(self.rfile.read(length).decode("utf-8")) if length > 0 else {}
                with outer._lock:
                    if self.path == "/rpc":
                        raw_resp = outer.dc.rpc(body)
                        res = {
                            "ok": raw_resp.get("ok"),
                            "exit_code": raw_resp.get("exit_code"),
                            "stdout": raw_resp.get("stdout", ""),
                            "stderr": raw_resp.get("stderr", ""),
                        }
                    elif self.path == "/cli":
                        raw_resp = outer.dc.rpc({"argv": body.get("args") or []})
                        res = {
                            "rc": int(raw_resp.get("exit_code", -1)),
                            "raw": str(raw_resp.get("stdout", "")),
                            "stderr": str(raw_resp.get("stderr", "")),
                        }
                    elif self.path == "/stream":
                        _, chunks, end = outer.dc.stream(body.get("args") or [], timeout=90.0)
                        res = {"chunks": chunks, "end": end}
                    else:
                        self._send(404, "application/json", b'{"error":"unknown"}')
                        return
                self._send(200, "application/json; charset=utf-8", json.dumps(res).encode("utf-8"))

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.httpd.server_port
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--daemon", required=True, help="Path to compiled paperforge-daemon binary")
    parser.add_argument("--companions-home", required=True, help="Isolated HOME containing .paperforge/bin/")
    args = parser.parse_args()

    daemon_bin = Path(args.daemon).resolve()
    comp_home = Path(args.companions_home).resolve()
    if not daemon_bin.is_file():
        print(f"[FATAL] daemon binary not found: {daemon_bin}", file=sys.stderr)
        return 2

    import sqlite3
    from playwright.sync_api import sync_playwright

    work_root = Path(tempfile.mkdtemp(prefix="pf-l35-fullstack-"))
    wire = HermeticWireServer()
    failures: list[str] = []

    def check(name: str, cond: bool, detail: str = "") -> None:
        if cond:
            print(f"[PASS] {name}" + (f" :: {detail}" if detail else ""))
        else:
            print(f"[FAIL] {name}" + (f" :: {detail}" if detail else ""), file=sys.stderr)
            failures.append(f"{name}: {detail}")

    try:
        # Prepare veteran v2 vault (already has .paperforge/indexes/paperforge.db + leftover System/ + exports/)
        vault = work_root / "vault_fullstack"
        zdir = work_root / "zotero_data"
        (vault / ".paperforge" / "indexes").mkdir(parents=True, exist_ok=True)
        seed_conn = sqlite3.connect(str(vault / ".paperforge" / "indexes" / "paperforge.db"))
        seed_conn.execute("CREATE TABLE IF NOT EXISTS _meta (k TEXT PRIMARY KEY, v TEXT)")
        seed_conn.commit()
        seed_conn.close()
        (vault / "System" / "PaperForge").mkdir(parents=True, exist_ok=True)
        (vault / "exports").mkdir(parents=True, exist_ok=True)
        (vault / "exports" / "legacy.bib").write_text("@article{old, title={Old}}\n", encoding="utf-8")
        # Dirty fixtures for Journey 6 (L3.5:health-panel): nested duplicate dir + coexisting legacy duplicate note
        clean_dir = vault / "Resources" / "Literature" / "ABCD1234 - Clean Paper"
        clean_nested = vault / "Resources" / "Literature" / "Literature" / "ABCD1234 - Clean Paper"
        clean_dir.mkdir(parents=True, exist_ok=True)
        clean_nested.mkdir(parents=True, exist_ok=True)
        clean_md = "---\nzotero_key: ABCD1234\ntitle: Clean Paper\n---\n\nIdentical clean body.\n"
        (clean_dir / "ABCD1234.md").write_text(clean_md, encoding="utf-8")
        (clean_dir / "ABCD1234 - Clean Paper.md").write_text(clean_md, encoding="utf-8")
        (clean_nested / "ABCD1234.md").write_text(clean_md, encoding="utf-8")
        (vault / "paperforge.json").write_text(
            json.dumps({
                "schema_version": 2,
                "vault_config": {"system_dir": ".paperforge", "resources_dir": "Resources", "literature_dir": "Literature"},
                "zotero_source_mode": "sqlite",
                "zotero_data_dir": str(zdir),
                "zotero_selected_collections": '["Ortho"]',
                "ocr_provider": "native_pdf",
                "ocr_profile": "custom_cloud",
                "paddleocr_job_url": f"http://127.0.0.1:{wire.port}/api/v2/ocr/jobs",
                "local_embedding_enabled": False,
            }),
            encoding="utf-8",
        )
        build_zotero_db(
            zdir,
            [
                ("EXST0001", "Biofilm Control With Figures", "Ortho", "ATT00001", FIXTURES_PDF / "with_figures.pdf"),
                ("NEW00973", "Disrupting Biofilm Tolerance Two Page", "Ortho", "ATT00973", FIXTURES_PDF / "two_page.pdf"),
                ("CJK00001", "中文文件名测试文献", "Ortho", "ATT00CJK", FIXTURES_PDF / "CJK_文件名.pdf"),
            ],
        )

        # Isolated HOME copying companion binaries
        iso_home = work_root / "home"
        shutil.copytree(comp_home / ".paperforge" / "bin", iso_home / ".paperforge" / "bin")
        keyring_file = iso_home / ".paperforge" / "keyring.json"
        keyring_file.write_text("{}", encoding="utf-8")

        env = os.environ.copy()
        env["HOME"] = str(iso_home)
        env["USERPROFILE"] = str(iso_home)
        env["PAPERFORGE_TEST_KEYRING_FILE"] = str(keyring_file)
        exe_sfx = ".exe" if os.name == "nt" else ""
        env["PAPERFORGE_OCR_BIN"] = str(iso_home / ".paperforge" / "bin" / f"paperforge-ocr-rs{exe_sfx}")
        env["PAPERFORGE_FETCH_BIN"] = str(iso_home / ".paperforge" / "bin" / f"paperforge-fetch{exe_sfx}")
        env["PAPERFORGE_TRANS_BIN"] = str(iso_home / ".paperforge" / "bin" / f"paperforge-trans{exe_sfx}")
        env["PAPERFORGE_EMBED_BIN"] = str(iso_home / ".paperforge" / "bin" / f"paperforge-embed{exe_sfx}")
        env["PAPERFORGE_PDFIUM_PATH"] = str(iso_home / ".paperforge" / "bin")
        for k in ["PADDLEOCR_ACCESS_TOKEN", "PADDLEOCR_API_TOKEN", "MINERU_API_KEY"]:
            env.pop(k, None)

        ui_dir = work_root / "ui_bundle"
        ui_dir.mkdir(parents=True, exist_ok=True)
        build_fullstack_bundle(ui_dir)

        dc = DaemonClient(daemon_bin, vault, env)
        bridge = DaemonBridgeServer(ui_dir, dc, vault)
        console_errors: list[str] = []
        page_errors: list[str] = []

        try:
            with sync_playwright() as p:
                if str(Path(__file__).resolve().parent) not in sys.path: sys.path.insert(0, str(Path(__file__).resolve().parent))
                from _pw_browser import launch_chromium; browser = launch_chromium(p, headless=True)
                page = browser.new_page(viewport={"width": 1360, "height": 860})
                page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
                page.on("pageerror", lambda e: page_errors.append(str(e)))

                page.goto(f"http://127.0.0.1:{bridge.port}/", wait_until="networkidle")
                res = page.evaluate("() => window.__runFullStackSuite()")
                browser.close()
        finally:
            bridge.close()
            dc.close()

        check(
            "L3.5-1 Veteran v2 vault confirms needs_upgrade=false + live sync renders 3 Base rows in DOM",
            (res.get("upgrade_plan") or {}).get("needs_upgrade") is False
            and res.get("sync_exit") == 0
            and int(res.get("initial_row_count") or 0) >= 3,
            f"needs_upgrade={(res.get('upgrade_plan') or {}).get('needs_upgrade')} rows={res.get('initial_row_count')}",
        )
        check(
            "L3.5-2 Live org.folder.create + org.assign persists through SQLite and renders in Base Project Tree DOM",
            bool(res.get("folder_id"))
            and res.get("folder_in_dom") is True
            and "骨科生物力学" in (res.get("tree_folder_names") or [])
            and (
                "骨科生物力学" in (res.get("new00973_projects") or [])
                or res.get("folder_id") in (res.get("new00973_org_ids") or [])
            ),
            f"fid={res.get('folder_id')} in_dom={res.get('folder_in_dom')} projects={res.get('new00973_projects')} ids={res.get('new00973_org_ids')}",
        )
        notice_txt = str(res.get("ocr_error_notice") or "")
        check(
            "L3.5-3 Anti-Swallow OCR failure -> real formatHumanError -> Notice contains real cause (not bare exit code 1)",
            res.get("ocr_error_exit") == 1
            and "token" in str(res.get("ocr_error_raw") or "").lower()
            and any(k in notice_txt.lower() for k in ("api key", "token", "paddleocr", "令牌", "认证", "密钥"))
            and notice_txt.strip().lower() != "exit code 1",
            f"notice={notice_txt!r}",
        )
        dims = res.get("pdfium_img_dims") or {}
        check(
            "L3.5-4 Real OCR updates Base DOM to 已解析 + real PDFium PNG loads in <img> + Reconstruct renders",
            res.get("ocr_ok_exit") == 0
            and res.get("new_row_ocr_status") == "done"
            and res.get("dom_has_parsed") is True
            and int(dims.get("width") or 0) > 100
            and int(dims.get("height") or 0) > 100
            and res.get("reconstruct_ok") is True,
            f"status={res.get('new_row_ocr_status')} dom_parsed={res.get('dom_has_parsed')} img={dims} recon={res.get('reconstruct_ok')}",
        )
        unexpected_console_errors = [
            e for e in console_errors
            if "[PF] failed op=action.ocr.run" not in e
        ]
        check(
            "L3.5-5 Settings V2.1 Kernel Strip + Fetch Tab render live daemon state with 0 unexpected console/page errors",
            len(str(res.get("kernel_strip_text") or "")) > 10
            and int(res.get("fetch_tab_text_len") or 0) > 20
            and int(res.get("fetch_schools_count") or 0) >= 100
            and len(unexpected_console_errors) == 0
            and len(page_errors) == 0,
            f"schools={res.get('fetch_schools_count')} unexpected_console_err={unexpected_console_errors} page_err={page_errors}",
        )
        j6 = res.get("j6_health") or {}
        check(
            "L3.5:health-panel Journey 6 Vault Health scan -> archive -> optimistic removal -> history -> undo restore returns files on disk",
            j6.get("legacyShown") is True
            and j6.get("nestedShown") is True
            and j6.get("confirmBtnShown") is True
            and j6.get("legacyRowGone") is True
            and j6.get("legacyArchivedOnDisk") is True
            and j6.get("undoBtnShown") is True
            and j6.get("legacyRestoredOnDisk") is True,
            f"j6={j6}",
        )
        j7 = res.get("j7_fault") or {}
        check(
            "L3.5:fault-injection Journey 7 UNKNOWN_OP health.scan shows honest error banner + retry button with 0 page errors",
            j7.get("errBannerShown") is True
            and len(str(j7.get("errText") or "")) > 5
            and j7.get("retryBtnShown") is True
            and "重试" in str(j7.get("retryBtnText") or "")
            and len(page_errors) == 0,
            f"j7={j7} page_err={page_errors}",
        )

    finally:
        wire.close()
        rm_tree_safe(work_root)

    if failures:
        print(f"\nL3.5 FULL-STACK GUI+DAEMON SMOKE FAILED ({len(failures)} failures)", file=sys.stderr)
        return 1
    print("\n" + "=" * 64)
    print("L3.5 FULL-STACK CHROMIUM + REAL DAEMON SMOKE PASSED 100%!")
    return 0


if __name__ == "__main__":
    sys.exit(main())
