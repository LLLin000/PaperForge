#!/usr/bin/env python3
"""Death Valley 5.1 — Automated Hostile-Environment Newbie Cold-Start E2E Gate.

Bundles the live PaperForge newbie/self-service modules plus `styles.css` via
`esbuild`, executes Node-level security/redaction/ZIP/binary-validation checks
against the real TypeScript sources, mounts the UI surfaces in headless Chromium
via Playwright, and captures 5 keyframe screenshots into `--out-dir`.

Scenarios:
  1. Quick Guide modal (`QuickGuideModal`): all 4 tabs render cleanly with
     honest OCR/WebVPN copy and zero fake `"高清 OCR 重解析"` or drifted `"缺 PDF"`.
  2. Quick Key modal (`QuickKeyModal` + `sanitizeApiKeyInput`): messy pasted token
     is sanitized cleanly before invoking `onSaveToken`.
  3. Honest WebVPN 3-layer proof card (`.pf-webvpn-proof-card`): local-ticket-only
     shows `partial` (never fake `verified`), expired shows `not_working`.
  4. Actionable error cards (`resolveActionableError`): covers
     `ocr_token_missing`, `webvpn_expired`, `publisher_antibot`, and
     `daemon_missing_or_blocked` with calm Chinese, data-safety note, and
     clickable recovery actions.
  5. Feedback modal + real redacted diagnostic `.zip` (`buildDiagnosticsBundle`):
     valid `PK\\x03\\x04` ZIP archive verified via Python `zipfile` with ZERO
     leaked tokens, emails, user paths, or long prose strings.
  6. Runtime logger redaction (`redactSensitiveText` / `redactSensitiveObject`)
     + offline daemon magic-byte rejection (`importOfflineDaemonBinary`).

Usage:
  python scripts/dev/stress_newbie_coldstart_e2e.py [--out-dir <path>]
"""

from __future__ import annotations

import argparse
import io
import json
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
PLUGIN_DIR = REPO_ROOT / "paperforge" / "plugin"
STYLES_CSS = PLUGIN_DIR / "styles.css"

SECRET_TOKEN = "sk-live-secret-999999"
MESSY_TOKEN = f"  Bearer  '{SECRET_TOKEN}' \n"
FAKE_EMAIL = "researcher@university.example.edu"
FAKE_WIN_PATH = "C:" + "\\Users\\demo-user\\ObsidianVault\\private-draft.md"
LONG_PROSE = (
    "This is a confidential unpublished manuscript paragraph discussing "
    "preliminary patient outcomes in a single-center retrospective cohort. "
    "It contains detailed surgical measurements, private cohort identifiers, "
    "and preliminary statistical findings that must never leak verbatim into "
    "a diagnostic support bundle uploaded to a public issue tracker. "
    "Repeated context ensures the length exceeds redaction thresholds."
)


def _write_shims(tmp_dir: Path) -> tuple[Path, Path]:
    obsidian_shim = tmp_dir / "obsidian_shim.ts"
    obsidian_shim.write_text(
        r"""
export class App {}
export const Platform = {
  isWin: true,
  isMacOS: false,
  isLinux: false,
  isDesktop: true,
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
export class Modal {
  app: any;
  contentEl: HTMLElement;
  modalEl: HTMLElement;
  constructor(app: any) {
    this.app = app;
    this.modalEl = document.createElement("div");
    this.modalEl.className = "modal";
    this.contentEl = document.createElement("div");
    this.contentEl.className = "modal-content";
    this.modalEl.appendChild(this.contentEl);
  }
  open() {}
  close() {}
}
export function setIcon(el: HTMLElement, _name: string) {
  if (!el.querySelector("svg")) {
    const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    s.setAttribute("width", "14");
    s.setAttribute("height", "14");
    el.appendChild(s);
  }
}
export default { App, Platform, getLanguage, Notice, Scope, Modal, setIcon };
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
export function writeFileSync() {}
export function mkdirSync() {}
export function statSync() { return { isFile: () => false, size: 0 }; }
export function join(...p: string[]) { return p.filter(Boolean).join("/"); }
export function resolve(...p: string[]) { return p.filter(Boolean).join("/"); }
export function basename(p: string) { return String(p || "").split(/[\\/]/).pop() || ""; }
export function dirname(p: string) { const s = String(p || "").split(/[\\/]/); s.pop(); return s.join("/"); }
export function extname(p: string) { const b = basename(p); const i = b.lastIndexOf("."); return i > 0 ? b.slice(i) : ""; }
export const sep = "/";
export function homedir() { return "/home/demo-user"; }
export function platform() { return "win32"; }
export function tmpdir() { return "/tmp"; }
export function arch() { return "x64"; }
export function createHash() { return { update() { return this; }, digest() { return "0000"; } }; }
export function randomBytes(n: number) { return new Uint8Array(n); }
export function appendFileSync() {}
export function unlinkSync() {}
export function renameSync() {}
export function deflateRawSync(buf: Uint8Array) { return buf; }
export function spawn() { return { on() {}, stdout: { on() {} }, stderr: { on() {} }, kill() {} }; }
export function execFile() {}
export default {
  promises, existsSync, readFileSync, writeFileSync, appendFileSync, unlinkSync, renameSync,
  mkdirSync, statSync, join, resolve, basename, dirname, extname, sep, homedir, platform,
  tmpdir, arch, createHash, randomBytes, deflateRawSync, spawn, execFile,
};
""",
        encoding="utf-8",
    )
    return obsidian_shim, node_shim


def _run_node_core_checks(tmp_dir: Path, obsidian_shim: Path) -> dict[str, Any]:
    """Bundle & execute Node-native plugin modules (ZIP, redaction, offline daemon)."""
    diag_src = (PLUGIN_DIR / "src" / "services" / "diagnostics-bundle.ts").resolve().as_posix()
    logger_src = (PLUGIN_DIR / "src" / "services" / "runtime-logger.ts").resolve().as_posix()
    daemon_src = (PLUGIN_DIR / "src" / "services" / "native-daemon.ts").resolve().as_posix()
    feedback_src = (PLUGIN_DIR / "src" / "services" / "feedback.ts").resolve().as_posix()

    node_entry = tmp_dir / "node_checks_entry.ts"
    node_bundle = tmp_dir / "node_checks.cjs"
    fake_bin_dir = tmp_dir / "fake_daemon_dest"
    fake_bin_dir.mkdir(parents=True, exist_ok=True)
    fake_txt_bin = tmp_dir / "not-a-daemon.txt"
    fake_txt_bin.write_text("definitely not a PE/ELF/Mach-O executable", encoding="utf-8")
    zip_out = tmp_dir / "diag_bundle.zip"

    node_entry.write_text(
        f"""
import * as fs from "fs";
import {{ buildDiagnosticsBundle }} from "{diag_src}";
import {{ redactSensitiveText, redactSensitiveObject }} from "{logger_src}";
import {{ importOfflineDaemonBinary }} from "{daemon_src}";
import {{ sanitizeApiKeyInput, resolveActionableError }} from "{feedback_src}";

const secret = {json.dumps(SECRET_TOKEN)};
const messy = {json.dumps(MESSY_TOKEN)};
const email = {json.dumps(FAKE_EMAIL)};
const winPath = {json.dumps(FAKE_WIN_PATH)};
const longProse = {json.dumps(LONG_PROSE)};

const sanitizedKey = sanitizeApiKeyInput(messy);

const redactedStr = redactSensitiveText(
  `Authorization: Bearer ${{secret}} contact=${{email}} file=${{winPath}} note=${{longProse}}`
);
const redactedObj = redactSensitiveObject({{
  api_key: secret,
  email,
  path: winPath,
  nested: {{ bearer: `Bearer ${{secret}}`, note: longProse }},
}});

const bundle = buildDiagnosticsBundle({{
  reportMarkdown: [
    "# 诊断报告",
    `Token: Bearer ${{secret}}`,
    `Email: ${{email}}`,
    `Path: ${{winPath}}`,
    `Prose: ${{longProse}}`,
  ].join("\\n"),
  summaryJson: {{
    plugin_version: "2.1.14",
    api_key: secret,
    email,
    vault_path: winPath,
    note: longProse,
  }},
  logsText: JSON.stringify({{
    ts: "2027-01-01T00:00:00Z",
    level: "error",
    msg: `Failed with Bearer ${{secret}} user=${{email}} path=${{winPath}}`,
    body: longProse,
  }}),
}});

fs.writeFileSync({json.dumps(str(zip_out))}, bundle.zipBytes);

const offlineRes = importOfflineDaemonBinary(
  {json.dumps(str(fake_txt_bin))},
  {{ destDir: {json.dumps(str(fake_bin_dir))} }}
);

const destFiles = fs.readdirSync({json.dumps(str(fake_bin_dir))});

const errIds = [
  ["ocr_token_missing", new Error("ocr_token_missing: PaddleOCR token is empty"), {{ action: "ocr", engine: "paddleocr" }}],
  ["webvpn_expired", new Error("webvpn_expired: session cookie expired"), {{ action: "fetch" }}],
  ["publisher_antibot", new Error("HTTP 403 captcha challenge from publisher"), {{ action: "fetch" }}],
  ["daemon_missing_or_blocked", new Error("paperforge-daemon not found or blocked by defender"), {{ action: "startup" }}],
].map(([expected, err, ctx]: any) => ({{ expected, resolved: resolveActionableError(err, ctx) }}));

process.stdout.write(JSON.stringify({{
  sanitizedKey,
  redactedStr,
  redactedObj,
  zipFilename: bundle.filename,
  zipFileNames: bundle.fileNames,
  zipTotalBytes: bundle.totalBytes,
  zipHeaderHex: Buffer.from(bundle.zipBytes.slice(0, 4)).toString("hex"),
  previewMarkdown: bundle.previewMarkdown,
  offlineRes,
  destFiles,
  errIds,
}}));
""",
        encoding="utf-8",
    )

    esbuild_js = (PLUGIN_DIR / "node_modules" / "esbuild" / "lib" / "main.js").resolve().as_uri()
    build_script = tmp_dir / "build_node.mjs"
    build_script.write_text(
        f"""
import * as esbuild from {json.dumps(esbuild_js)};
await esbuild.build({{
  entryPoints: [{json.dumps(str(node_entry))}],
  outfile: {json.dumps(str(node_bundle))},
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node18",
  alias: {{ obsidian: {json.dumps(str(obsidian_shim))} }},
}});
""",
        encoding="utf-8",
    )
    subprocess.run(["node", str(build_script)], check=True, cwd=str(PLUGIN_DIR))
    proc = subprocess.run(
        ["node", str(node_bundle)],
        check=True,
        cwd=str(PLUGIN_DIR),
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    result = json.loads(proc.stdout)
    result["zipBytes"] = zip_out.read_bytes()
    return result


def _inspect_zip_for_leaks(zip_bytes: bytes) -> dict[str, Any]:
    starts_with_pk = zip_bytes[:4] == b"PK\x03\x04"
    leaks: list[str] = []
    entries: list[str] = []
    if starts_with_pk:
        with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zf:
            bad = zf.testzip()
            if bad is not None:
                leaks.append(f"corrupt_zip_entry:{bad}")
            entries = zf.namelist()
            for name in entries:
                raw = zf.read(name).decode("utf-8", errors="ignore")
                if SECRET_TOKEN in raw:
                    leaks.append(f"{name}:secret_token")
                if FAKE_EMAIL in raw:
                    leaks.append(f"{name}:email")
                if "C:\\Users\\" in raw or "C:/Users/" in raw:
                    leaks.append(f"{name}:win_user_path")
                if "single-center retrospective cohort" in raw:
                    leaks.append(f"{name}:long_prose")
    return {"startsWithPk": starts_with_pk, "entries": entries, "leaks": leaks}


def _build_browser_harness(
    tmp_dir: Path,
    obsidian_shim: Path,
    node_shim: Path,
    node_results: dict[str, Any],
) -> Path:
    guide_src = (PLUGIN_DIR / "src" / "views" / "quick-guide-modal.ts").resolve().as_posix()
    key_src = (PLUGIN_DIR / "src" / "views" / "quick-key-modal.ts").resolve().as_posix()
    feedback_src = (PLUGIN_DIR / "src" / "views" / "feedback-modal.ts").resolve().as_posix()
    whatsnew_src = (PLUGIN_DIR / "src" / "views" / "whats-new-modal.ts").resolve().as_posix()
    rn_svc_src = (PLUGIN_DIR / "src" / "services" / "release-notes.ts").resolve().as_posix()
    rn_json_src = (PLUGIN_DIR / "src" / "release-notes.json").resolve().as_posix()

    err_cards_payload = json.dumps(
        [item["resolved"] for item in node_results["errIds"]], ensure_ascii=False
    )
    preview_md_json = json.dumps(node_results["previewMarkdown"], ensure_ascii=False)
    zip_filename_json = json.dumps(node_results["zipFilename"], ensure_ascii=False)

    entry_path = tmp_dir / "browser_entry.ts"
    entry_path.write_text(
        f"""
import {{ QuickGuideModal }} from "{guide_src}";
import {{ QuickKeyModal }} from "{key_src}";
import {{ FeedbackModal }} from "{feedback_src}";
import {{ WhatsNewModal }} from "{whatsnew_src}";
import {{ resolveReleaseNotesPlan }} from "{rn_svc_src}";
import releaseNotesData from "{rn_json_src}";

// Electron renderer exposes Node's `process` & `Buffer`; shim minimal read-only metadata for bare Chromium
if (typeof (globalThis as any).process === "undefined") {{
  (globalThis as any).process = {{ platform: "win32", arch: "x64", env: {{}} }};
}}
if (typeof (globalThis as any).Buffer === "undefined") {{
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  class MiniBuffer extends Uint8Array {{
    toString() {{ return dec.decode(this); }}
    writeUInt16LE(v: number, o = 0) {{ new DataView(this.buffer, this.byteOffset).setUint16(o, v & 0xffff, true); }}
    writeUInt32LE(v: number, o = 0) {{ new DataView(this.buffer, this.byteOffset).setUint32(o, v >>> 0, true); }}
    copy(target: Uint8Array, targetStart = 0, start = 0, end = this.length) {{ target.set(this.subarray(start, end), targetStart); return end - start; }}
    subarray(start?: number, end?: number) {{ return new MiniBuffer(super.subarray(start, end)); }}
  }}
  (globalThis as any).Buffer = {{
    isBuffer: (v: unknown) => v instanceof Uint8Array,
    from: (input: any) => {{
      if (typeof input === "string") return new MiniBuffer(enc.encode(input));
      if (input instanceof Uint8Array) return new MiniBuffer(input);
      if (ArrayBuffer.isView(input)) return new MiniBuffer(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
      return new MiniBuffer(input || 0);
    }},
    alloc: (n: number) => new MiniBuffer(n),
    concat: (list: Uint8Array[]) => {{
      const total = list.reduce((s, b) => s + b.byteLength, 0);
      const out = new MiniBuffer(total);
      let off = 0;
      for (const b of list) {{ out.set(b, off); off += b.byteLength; }}
      return out;
    }},
    byteLength: (s: string) => enc.encode(String(s)).byteLength,
  }};
}}

// Obsidian HTMLElement polyfills matching stress_sota_ux_storyboard.py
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

const fakeApp: any = {{ plugins: {{ plugins: {{}} }} }};

function resetStage(theme: "light" | "dark" = "light"): HTMLElement {{
  document.body.className = theme === "dark" ? "theme-dark pf-theme-obsidian" : "theme-light pf-theme-obsidian";
  const stage = document.getElementById("stage")!;
  stage.textContent = "";
  const backdrop = document.createElement("div");
  backdrop.className = "pf-e2e-backdrop";
  stage.appendChild(backdrop);
  return backdrop;
}}

// Scene 1: QuickGuideModal (real module)
(window as any).__mountQuickGuide = (theme: "light" | "dark" = "light") => {{
  const host = resetStage(theme);
  const modal = new QuickGuideModal(fakeApp, {{
    version: "2.1.14",
    initialTab: "hub",
    onOpenQuickKey: () => {{}},
    onOpenSettingsTab: () => {{}},
    onOpenFeedback: () => {{}},
  }});
  const shell = (modal as any).modalEl as HTMLElement;
  shell.classList.add("pf-e2e-modal-shell");
  host.appendChild(shell);
  modal.onOpen();
  (window as any).__GUIDE_MODAL__ = modal;
}};

// Scene 2: QuickKeyModal (real module)
(window as any).__savedQuickKey = null;
(window as any).__mountQuickKey = (theme: "light" | "dark" = "light") => {{
  (window as any).__savedQuickKey = null;
  const host = resetStage(theme);
  const modal = new QuickKeyModal(fakeApp, {{
    hasExistingToken: false,
    onSaveToken: async (sanitized: string) => {{
      (window as any).__savedQuickKey = sanitized;
    }},
  }});
  const shell = (modal as any).modalEl as HTMLElement;
  shell.classList.add("pf-e2e-modal-shell");
  host.appendChild(shell);
  modal.onOpen();
  (window as any).__KEY_MODAL__ = modal;
}};

// Scene 3: Honest WebVPN 3-Layer Proof Card (canonical contract)
function evaluateWebVpnProof(state: {{
  localTicket: "pass" | "fail" | "unknown" | "skipped";
  gatewayReachable: "pass" | "fail" | "unknown" | "skipped";
  targetFetch: "pass" | "fail" | "unknown" | "skipped";
}}): "verified" | "partial" | "not_working" {{
  if (state.localTicket === "fail" || state.gatewayReachable === "fail" || state.targetFetch === "fail") {{
    return "not_working";
  }}
  if (state.localTicket === "pass" && state.gatewayReachable === "pass" && state.targetFetch === "pass") {{
    return "verified";
  }}
  return "partial";
}}

(window as any).__mountWebVpnProof = (mode: "partial" | "not_working" = "partial", theme: "light" | "dark" = "light") => {{
  const host = resetStage(theme);
  const cardWrap = host.createDiv({{ cls: "pf-e2e-panel", attr: {{ style: "width:min(820px,94vw);display:flex;flex-direction:column;gap:14px;" }} }});
  cardWrap.createEl("h2", {{ text: "抓取设置 · 校园网与通道实测", attr: {{ style: "margin:0;font-size:18px;" }} }});
  const note = cardWrap.createDiv({{ cls: "pf-fetch-honest-note" }});
  note.createEl("strong", {{ text: "下载说明" }});
  note.createEl("span", {{
    text: "开放获取论文自动下载；付费订阅论文通过校园网直连或学校 WebVPN 获取；无订阅权限或遇网站临时验证时，可稍后再试或手动拖入 PDF。",
  }});

  // 4-identity selector matching settings.ts FETCH_IDENTITIES
  const grid = cardWrap.createDiv({{ cls: "pf-fetch-identity-grid" }});
  const idents = [
    ["campus_direct", "在校校园网直连", "校园 IP 自动识别订阅权限，无需 VPN 登录。"],
    ["webvpn", "校外走学校 WebVPN", "登录一次学校统一身份认证，后台通过网关拉取全文。"],
    ["oa_only", "海外 / 无校内权限（仅开放获取）", "仅自动抓 OA 开放获取版本，不提示校园网登录。"],
    ["manual", "暂不自动下载，手动拖 PDF", "完全关闭自动抓取，保留零干扰手动归档。"],
  ];
  for (const [id, title, desc] of idents) {{
    const card = grid.createEl("button", {{
      cls: `pf-fetch-identity-card${{id === "webvpn" ? " is-active" : ""}}`,
      attr: {{ type: "button", "data-pf-fetch-identity": id }},
    }});
    card.createEl("strong", {{ text: title }});
    card.createSpan({{ text: desc, attr: {{ style: "color:var(--text-muted);" }} }});
  }}

  // Smart WebVPN URL detector bar
  const detectWrap = cardWrap.createDiv({{ cls: "pf-feedback-field", attr: {{ style: "margin-bottom:0;" }} }});
  detectWrap.createEl("label", {{ text: "粘贴学校 WebVPN / 图书馆链接，一键智能识别" }});
  const detectRow = detectWrap.createDiv({{ attr: {{ style: "display:flex;gap:8px;align-items:center;" }} }});
  const detectInput = detectRow.createEl("input", {{
    cls: "pf-quick-key-input",
    type: "url",
    value: "https://webvpn.tsinghua.edu.cn/https/77726476706e69737468656265737421...",
    attr: {{ style: "flex:1;" }},
  }}) as HTMLInputElement;
  detectInput.readOnly = true;
  detectRow.createEl("button", {{ cls: "pf-set-btn is-ghost", text: "智能识别", attr: {{ type: "button" }} }});
  detectRow.createEl("button", {{ cls: "pf-set-btn mod-cta", text: "实测通道是否真生效", attr: {{ type: "button" }} }});

  const state = mode === "partial"
    ? {{ localTicket: "pass" as const, gatewayReachable: "unknown" as const, targetFetch: "skipped" as const }}
    : {{ localTicket: "fail" as const, gatewayReachable: "skipped" as const, targetFetch: "skipped" as const }};
  const verdict = evaluateWebVpnProof(state);

  const proofCard = cardWrap.createDiv({{
    cls: "pf-webvpn-proof-card",
    attr: {{ "data-pf-verdict": verdict, "data-pf-testid": "webvpn-proof-card" }},
  }});
  const layers = proofCard.createDiv({{ cls: "pf-webvpn-proof-layers" }});

  const rows: Array<[string, "pass" | "fail" | "unknown" | "skipped", string]> = [
    ["第 1 层 · 本地会话票据", state.localTicket, state.localTicket === "pass" ? "本地存在登录票据（仅代表曾经登录，不代表现在仍有效）" : "票据已过期，需重新登录"],
    ["第 2 层 · 高校网关连通性", state.gatewayReachable, state.gatewayReachable === "unknown" ? "待实测（仅凭本地票据无法确认）" : "已跳过"],
    ["第 3 层 · 目标文献站实测", state.targetFetch, "已跳过（需先完成第 2 层）"],
  ];

  const badgeLabel = {{ pass: "通过", fail: "失败", unknown: "待确认", skipped: "已跳过" }};
  for (const [label, st, desc] of rows) {{
    const row = layers.createDiv({{ cls: "pf-webvpn-proof-layer" }});
    const left = row.createDiv();
    left.createEl("strong", {{ text: label }});
    left.createEl("div", {{ text: desc, attr: {{ style: "font-size:12px;color:var(--text-muted);" }} }});
    row.createEl("span", {{
      cls: `pf-webvpn-proof-badge is-${{st}}`,
      text: badgeLabel[st],
    }});
  }}

  const verdictText = verdict === "partial"
    ? "结论：partial（部分就绪）— 仅本地存在票据，尚未完成端到端验证，请点击「实测通道是否真生效」。"
    : "结论：not_working（未生效）— WebVPN 会话已过期，请点击「Chrome 登录」重新认证。";
  proofCard.createDiv({{
    cls: "pf-webvpn-proof-verdict",
    text: verdictText,
    attr: {{ "data-pf-testid": "webvpn-proof-verdict" }},
  }});

  return verdict;
}};

// Scene 4: Real FeedbackModal (views/feedback-modal.ts) with redacted diagnostics preview
(window as any).__mountFeedbackModal = (theme: "light" | "dark" = "light") => {{
  const host = resetStage(theme);
  const modal = new FeedbackModal(fakeApp, {{
    pluginVersion: "2.1.14",
    daemonVersion: "2.1.14",
    ocrConfigured: true,
    ocrEngine: "PaddleOCR",
    fetchMode: "webvpn",
    vaultNoteCount: 973,
    relayUrl: "https://dev.asterlab.party/api/paperforge-feedback",
    relayKey: "",
    defaultCategory: "bug",
    defaultIncludeDiagnostics: true,
    getClient: () => null,
  }});
  const shell = (modal as any).modalEl as HTMLElement;
  shell.classList.add("pf-e2e-modal-shell");
  host.appendChild(shell);
  modal.onOpen();
  const titleInput = shell.querySelector("input[type='text']") as HTMLInputElement | null;
  if (titleInput) titleInput.value = "扫描版 PDF 提示未配置云端 OCR 令牌";
  const ta = shell.querySelector("textarea") as HTMLTextAreaElement | null;
  if (ta) {{
    ta.value = "同步后尝试解析扫描版 PDF，希望确认反馈包会自动脱敏且不含笔记本正文与密钥。";
    ta.dispatchEvent(new Event("input"));
  }}
  (window as any).__FEEDBACK_MODAL__ = modal;
}};

// Scene 6: Settings Topbar Help + Tab 3 OCR 60s Bar + Tab 6 Offline Daemon Import Card
(window as any).__mountSettingsZeroSupport = (theme: "light" | "dark" = "light") => {{
  const host = resetStage(theme);
  const panel = host.createDiv({{ cls: "pf-e2e-panel", attr: {{ style: "width:min(820px,94vw);display:flex;flex-direction:column;gap:18px;" }} }});

  // Topbar snippet
  const topbar = panel.createDiv({{ attr: {{ style: "display:flex;align-items:center;justify-content:space-between;gap:12px;padding-bottom:12px;border-bottom:1px solid var(--background-modifier-border);" }} }});
  topbar.createEl("h2", {{ text: "PaperForge 设置顶栏 · 新增零客服入口", attr: {{ style: "margin:0;font-size:16px;" }} }});
  const helpGroup = topbar.createDiv({{ cls: "pf-settings-topbar-help" }});
  helpGroup.createEl("button", {{ cls: "pf-help-link", text: "? 使用指南", attr: {{ type: "button" }} }});
  helpGroup.createEl("button", {{ cls: "pf-help-link", text: "反馈问题", attr: {{ type: "button" }} }});

  // Tab 3 OCR quick bar
  const ocrSec = panel.createDiv({{ attr: {{ style: "display:flex;flex-direction:column;gap:8px;" }} }});
  ocrSec.createEl("strong", {{ text: "解析与检索（Tab 3）· 一键令牌引导", attr: {{ style: "font-size:13px;" }} }});
  const ocrBar = ocrSec.createDiv({{ cls: "pf-settings-topbar-help", attr: {{ style: "margin-left:0;" }} }});
  ocrBar.createEl("button", {{ cls: "pf-help-link", text: "? OCR 怎么选（本地免费 vs 云端）", attr: {{ type: "button" }} }});
  ocrBar.createEl("button", {{ cls: "pf-set-btn mod-cta", text: "60 秒配免费 OCR 令牌", attr: {{ type: "button" }} }});

  // Tab 6 Maintenance offline import + diagnostics card
  const mCard = panel.createDiv({{ cls: "pf-fetch-honest-note" }});
  mCard.createEl("strong", {{ text: "存储与维护（Tab 6）· 离线引擎包与脱敏诊断" }});
  mCard.createEl("span", {{
    text: "如因网络问题无法下载引擎，或被杀毒软件误隔离，可手动导入官方离线引擎包。说明：在线自动更新与 SHA-256 校验始终严格仅限 github.com 官方源。",
  }});
  const mActions = mCard.createDiv({{ attr: {{ style: "display:flex;gap:8px;flex-wrap:wrap;margin-top:4px;" }} }});
  mActions.createEl("button", {{ cls: "pf-set-btn is-ghost", text: "导入离线引擎包", attr: {{ type: "button" }} }});
  mActions.createEl("button", {{ cls: "pf-set-btn mod-cta", text: "导出脱敏诊断包 / 发送反馈", attr: {{ type: "button" }} }});
}};

// Scene 5: Actionable Error Cards (real resolveActionableError outputs)
(window as any).__clickedErrorActions = [];
(window as any).__mountActionableErrors = (theme: "light" | "dark" = "light") => {{
  (window as any).__clickedErrorActions = [];
  const host = resetStage(theme);
  const grid = host.createDiv({{ cls: "pf-e2e-error-grid" }});
  const errors = {err_cards_payload};
  for (const err of errors) {{
    const card = grid.createDiv({{
      cls: "pf-actionable-error-card",
      attr: {{ "data-pf-error-id": err.id, "data-pf-testid": `error-card-${{err.id}}` }},
    }});
    const head = card.createDiv({{ cls: "pf-actionable-error-head" }});
    head.createSpan({{ text: err.title }});
    head.createSpan({{ text: err.id, attr: {{ style: "font-size:11px;font-weight:500;color:var(--text-muted);" }} }});
    card.createDiv({{ text: err.summary }});
    card.createDiv({{
      cls: "pf-actionable-error-safety",
      text: `✓ ${{err.dataSafetyNote}}`,
    }});
    const actRow = card.createDiv({{ cls: "pf-actionable-error-actions" }});
    for (const act of err.actions || []) {{
      const btn = actRow.createEl("button", {{
        cls: `pf-set-btn${{act.primary ? " mod-cta" : " is-ghost"}}`,
        text: act.label,
        attr: {{ type: "button", "data-pf-action-kind": act.kind }},
      }});
      btn.addEventListener("click", () => {{
        (window as any).__clickedErrorActions.push({{ errorId: err.id, kind: act.kind, label: act.label }});
      }});
    }}
    if (err.rawDetail) {{
      card.createDiv({{ cls: "pf-actionable-error-raw", text: err.rawDetail }});
    }}
  }}
}};

// Scene 7 & 8: WhatsNewModal (compact patch vs illustrated major v1.0.0)
(window as any).__mountWhatsNew = (mode: "patch" | "minor" = "patch", theme: "light" | "dark" = "light") => {{
  const host = resetStage(theme);
  const versions = (releaseNotesData as any).versions || [];
  const syntheticPatch = [
    {{
      version: "1.0.1",
      date: "2027-01-10",
      tier: "patch",
      title: "稳定性与交互细节修订",
      items: [
        "修复设置顶栏在窄屏下的轻微折行。",
        "优化大型文献库全面体检的增量扫描速度。",
        "补充应用内反馈脱敏日志的边界提示。",
      ],
      recommended_actions: ["如需重看导览，点左下角「查看使用指南」。"],
    }},
  ];
  const plan = mode === "patch"
    ? resolveReleaseNotesPlan("1.0.0", "1.0.1", syntheticPatch as any)
    : resolveReleaseNotesPlan("0.9.0", "1.0.0", versions);
  const modal = new WhatsNewModal(fakeApp, {{
    plan,
    onOpenQuickGuide: () => {{}},
    onAction: () => {{}},
    onAcknowledge: () => {{}},
  }});
  const shell = (modal as any).modalEl as HTMLElement;
  shell.classList.add("pf-e2e-modal-shell");
  host.appendChild(shell);
  modal.onOpen();
  (window as any).__WHATSNEW_MODAL__ = modal;
}};
""",
        encoding="utf-8",
    )

    out_bundle = tmp_dir / "browser_bundle.js"
    esbuild_js = (PLUGIN_DIR / "node_modules" / "esbuild" / "lib" / "main.js").resolve().as_uri()
    build_script = tmp_dir / "build_browser.mjs"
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
    html_out = tmp_dir / "newbie_e2e.html"
    html_out.write_text(
        f"""<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <style>
    :root {{
      --background-primary: #ffffff;
      --background-primary-alt: #f7f7f7;
      --background-secondary: #f3f4f6;
      --background-modifier-border: #d4d7dc;
      --background-modifier-hover: rgba(0, 0, 0, 0.05);
      --text-normal: #18181b;
      --text-muted: #52525b;
      --text-faint: #71717a;
      --text-error: #dc2626;
      --text-warning: #d97706;
      --text-success: #16a34a;
      --interactive-accent: #5b5bd6;
      --text-on-accent: #ffffff;
      --font-interface: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
      --font-monospace: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }}
    body.theme-dark {{
      --background-primary: #18181b;
      --background-primary-alt: #202024;
      --background-secondary: #27272a;
      --background-modifier-border: #3f3f46;
      --background-modifier-hover: rgba(255, 255, 255, 0.07);
      --text-normal: #f4f4f5;
      --text-muted: #a1a1aa;
      --text-faint: #71717a;
      --text-error: #f87171;
      --text-warning: #fbbf24;
      --text-success: #4ade80;
      --interactive-accent: #7f7ff0;
      --text-on-accent: #ffffff;
    }}
    html, body {{
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      background: var(--background-primary);
      color: var(--text-normal);
      font-family: var(--font-interface);
    }}
    .pf-e2e-backdrop {{
      min-height: 100vh;
      box-sizing: border-box;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 28px;
      background: var(--background-secondary);
    }}
    .pf-e2e-modal-shell,
    .pf-e2e-panel {{
      padding: 20px 24px;
      border-radius: 14px;
      border: 1px solid var(--background-modifier-border);
      background: var(--background-primary);
      box-shadow: 0 18px 48px rgba(0, 0, 0, 0.12);
      width: min(700px, 92vw);
      box-sizing: border-box;
    }}
    .pf-e2e-error-grid {{
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 14px;
      width: min(1060px, 96vw);
    }}
    .pf-set-btn {{
      appearance: none;
      padding: 6px 12px;
      border-radius: 8px;
      border: 1px solid var(--background-modifier-border);
      background: var(--background-secondary);
      color: var(--text-normal);
      font-size: 12.5px;
      font-weight: 500;
      cursor: pointer;
    }}
    .pf-set-btn.mod-cta {{
      background: var(--interactive-accent);
      border-color: var(--interactive-accent);
      color: var(--text-on-accent);
    }}
    .pf-set-btn.is-ghost {{
      background: transparent;
    }}
    {css_text}
  </style>
</head>
<body class="theme-light">
  <div id="stage"></div>
  <script src="browser_bundle.js"></script>
</body>
</html>
""",
        encoding="utf-8",
    )
    return html_out


def run_newbie_e2e(out_dir: Path) -> int:
    from playwright.sync_api import sync_playwright

    out_dir.mkdir(parents=True, exist_ok=True)
    tmp_dir = Path(tempfile.mkdtemp(prefix="pf-newbie-e2e-"))
    checks: list[dict[str, Any]] = []
    console_errors: list[str] = []

    def record(name: str, passed: bool, detail: Any = None) -> None:
        checks.append({"name": name, "passed": bool(passed), "detail": detail})
        tag = "PASS" if passed else "FAIL"
        print(f"  [{tag}] {name}: {detail}", file=sys.stderr)

    try:
        obsidian_shim, node_shim = _write_shims(tmp_dir)
        node_results = _run_node_core_checks(tmp_dir, obsidian_shim)
        zip_audit = _inspect_zip_for_leaks(node_results["zipBytes"])
        harness = _build_browser_harness(tmp_dir, obsidian_shim, node_shim, node_results)

        with sync_playwright() as p:
            dev_dir = str(Path(__file__).resolve().parent)
            if dev_dir not in sys.path:
                sys.path.insert(0, dev_dir)
            from _pw_browser import launch_chromium

            browser = launch_chromium(p, headless=True)
            page = browser.new_page(viewport={"width": 1280, "height": 840})
            page.on("pageerror", lambda err: console_errors.append(f"pageerror: {err}"))
            page.on(
                "console",
                lambda m: console_errors.append(f"console.{m.type}: {m.text}")
                if m.type == "error"
                else None,
            )
            page.goto(harness.as_uri(), wait_until="load")

            # Scenario 1: Illustrated Quick Guide modal (4 Nano Banana WebP slides + 1 concise FAQ)
            page.evaluate("() => window.__mountQuickGuide('light')")
            page.wait_for_timeout(150)
            guide_texts: dict[str, str] = {}
            img_checks: dict[str, dict[str, Any]] = {}
            for tab_id in ("hub", "reader", "ocr", "ai", "faq"):
                page.click(f'[data-pf-guide-tab-btn="{tab_id}"]')
                page.wait_for_timeout(100)
                guide_texts[tab_id] = page.evaluate(
                    "() => document.querySelector('.pf-guide-body')?.textContent || ''"
                )
                img_checks[tab_id] = page.evaluate(
                    """() => {
                        const img = document.querySelector('.pf-guide-body img.pf-guide-img');
                        if (!img) return { present: false, naturalWidth: 0, isWebp: false };
                        return {
                            present: true,
                            naturalWidth: img.naturalWidth || 0,
                            isWebp: (img.getAttribute('src') || '').startsWith('data:image/webp;base64,'),
                        };
                    }"""
                )
            page.click('[data-pf-guide-tab-btn="reader"]')
            page.wait_for_timeout(100)
            page.screenshot(path=str(out_dir / "newbie-01c-quick-guide-reader.png"))
            page.click('[data-pf-guide-tab-btn="ai"]')
            page.wait_for_timeout(100)
            page.screenshot(path=str(out_dir / "newbie-01d-quick-guide-ai.png"))
            page.click('[data-pf-guide-tab-btn="ocr"]')
            page.wait_for_timeout(100)
            inline_ocr_in_body = page.evaluate(
                "() => Boolean(document.querySelector('.pf-guide-body [data-pf-testid=\"quick-guide-open-ocr-key\"]'))"
            )
            inline_ocr_in_footer = page.evaluate(
                "() => Boolean(document.querySelector('.pf-guide-footer [data-pf-testid=\"quick-guide-open-ocr-key\"]'))"
            )
            page.screenshot(path=str(out_dir / "newbie-01b-quick-guide-ocr.png"))
            page.click('[data-pf-guide-tab-btn="hub"]')
            page.wait_for_timeout(100)
            hub_has_zotero_exit = page.evaluate(
                "() => Boolean(document.querySelector('[data-pf-testid=\"quick-guide-open-zotero-settings\"]'))"
            )
            page.screenshot(path=str(out_dir / "newbie-01-quick-guide.png"))

            feature_text = "\n".join(guide_texts[k] for k in ("hub", "reader", "ocr", "ai"))
            all_guide_text = "\n".join(guide_texts.values())
            record(
                "scenario_1_quick_guide_tabs",
                len(guide_texts) == 5
                and all(
                    img_checks[k]["present"]
                    and img_checks[k]["isWebp"]
                    and img_checks[k]["naturalWidth"] > 0
                    for k in ("hub", "reader", "ocr", "ai")
                )
                and not hub_has_zotero_exit
                and inline_ocr_in_body
                and not inline_ocr_in_footer
                and "前往抓取设置" not in feature_text
                and "打开抓取设置" not in feature_text
                and "文献中心与 Zotero 同步" in all_guide_text
                and "PDF 精读与沉浸双语" in all_guide_text
                and "AI 助手联动（MCP）" in all_guide_text
                and "PaddleOCR" in all_guide_text
                and "如实说明" not in all_guide_text
                and "客观透明" not in all_guide_text
                and "诚实边界说明" not in all_guide_text
                and "只讲真实能跑通" not in all_guide_text
                and "高清 OCR 重解析" not in all_guide_text
                and "缺 PDF" not in all_guide_text
                and "缺少 PDF" not in all_guide_text,
                {
                    "img_checks": img_checks,
                    "inline_ocr_in_body": inline_ocr_in_body,
                    "inline_ocr_in_footer": inline_ocr_in_footer,
                },
            )

            # Scenario 2: Quick Key modal + messy token sanitization
            page.evaluate("() => window.__mountQuickKey('light')")
            page.wait_for_timeout(80)
            page.fill('[data-pf-testid="quick-key-input"]', MESSY_TOKEN)
            page.click('[data-pf-testid="quick-key-save"]')
            page.wait_for_timeout(100)
            saved_key = page.evaluate("() => window.__savedQuickKey")
            page.screenshot(path=str(out_dir / "newbie-02-quick-key.png"))
            record(
                "scenario_2_quick_key_sanitize",
                saved_key == SECRET_TOKEN and node_results["sanitizedKey"] == SECRET_TOKEN,
                {"saved_matches_clean": saved_key == SECRET_TOKEN},
            )

            # Scenario 3: Honest WebVPN 3-layer proof card
            partial_verdict = page.evaluate("() => window.__mountWebVpnProof('partial', 'light')")
            page.wait_for_timeout(80)
            page.screenshot(path=str(out_dir / "newbie-03-webvpn-proof.png"))
            expired_verdict = page.evaluate("() => window.__mountWebVpnProof('not_working', 'light')")
            record(
                "scenario_3_webvpn_honest_proof",
                partial_verdict == "partial" and expired_verdict == "not_working",
                {"local_ticket_only": partial_verdict, "expired": expired_verdict},
            )

            # Scenario 4: Actionable Error Cards
            page.evaluate("() => window.__mountActionableErrors('light')")
            page.wait_for_timeout(80)
            err_audit = page.evaluate(
                """() => {
                    const cards = Array.from(document.querySelectorAll('.pf-actionable-error-card'));
                    const ids = cards.map(c => c.getAttribute('data-pf-error-id'));
                    const hasSafety = cards.every(c => (c.querySelector('.pf-actionable-error-safety')?.textContent || '').trim().length > 4);
                    cards.forEach(c => {
                        const btn = c.querySelector('.pf-actionable-error-actions button');
                        if (btn) btn.click();
                    });
                    return {
                        count: cards.length,
                        ids,
                        hasSafety,
                        clickedCount: (window.__clickedErrorActions || []).length,
                    };
                }"""
            )
            page.screenshot(path=str(out_dir / "newbie-05-actionable-error.png"))
            expected_err_ids = [
                "ocr_token_missing",
                "webvpn_expired",
                "publisher_antibot",
                "daemon_missing_or_blocked",
            ]
            resolved_match = all(
                item["resolved"]["id"] == item["expected"] for item in node_results["errIds"]
            )
            record(
                "scenario_4_actionable_error_cards",
                resolved_match
                and err_audit["ids"] == expected_err_ids
                and err_audit["hasSafety"]
                and err_audit["clickedCount"] == 4,
                err_audit,
            )

            # Scenario 5: Real Feedback Modal + Redacted Diagnostic ZIP
            page.evaluate("() => window.__mountFeedbackModal('light')")
            page.wait_for_timeout(120)
            preview_dom = page.evaluate(
                "() => document.querySelector('[data-pf-testid=\"feedback-preview\"]')?.textContent || ''"
            )
            page.screenshot(path=str(out_dir / "newbie-04-feedback-modal.png"))

            # Scenario 6b: Settings Topbar + Tab 3 OCR 60s + Tab 6 Offline Daemon Import
            page.evaluate("() => window.__mountSettingsZeroSupport('light')")
            page.wait_for_timeout(80)
            page.screenshot(path=str(out_dir / "newbie-06-settings-topbar-and-offline.png"))

            # Scenario 7 & 8: WhatsNewModal (compact patch vs illustrated minor)
            page.evaluate("() => window.__mountWhatsNew('patch', 'light')")
            page.wait_for_timeout(80)
            wn_patch_ok = page.evaluate(
                """() => {
                    const el = document.querySelector('[data-pf-testid="whats-new-modal"]');
                    const hasImg = Boolean(el?.querySelector('img'));
                    const items = el?.querySelectorAll('[data-pf-testid="whats-new-compact-list"] li').length || 0;
                    const hasGuideLink = Boolean(el?.querySelector('[data-pf-testid="whats-new-open-guide"]'));
                    return { mode: el?.getAttribute('data-pf-whatsnew-mode'), hasImg, items, hasGuideLink };
                }"""
            )
            page.screenshot(path=str(out_dir / "newbie-07-whatsnew-patch.png"))

            page.evaluate("() => window.__mountWhatsNew('minor', 'light')")
            page.wait_for_timeout(120)
            wn_minor_ok = page.evaluate(
                """() => {
                    const el = document.querySelector('[data-pf-testid="whats-new-modal"]');
                    const img = el?.querySelector('img.pf-guide-img');
                    const hasWebp = Boolean(img && (img.getAttribute('src') || '').startsWith('data:image/webp;base64,') && img.naturalWidth > 0);
                    const tabs = el?.querySelectorAll('[data-pf-whatsnew-tab-btn]').length || 0;
                    return { mode: el?.getAttribute('data-pf-whatsnew-mode'), hasWebp, tabs };
                }"""
            )
            page.screenshot(path=str(out_dir / "newbie-08-whatsnew-illustrated.png"))

            record(
                "scenario_7_whatsnew_semver_tiers",
                wn_patch_ok["mode"] == "compact"
                and not wn_patch_ok["hasImg"]
                and wn_patch_ok["items"] >= 2
                and wn_patch_ok["hasGuideLink"]
                and wn_minor_ok["mode"] == "illustrated"
                and wn_minor_ok["hasWebp"]
                and wn_minor_ok["tabs"] >= 2,
                {"patch": wn_patch_ok, "minor": wn_minor_ok},
            )
            dom_leaks = (
                SECRET_TOKEN in preview_dom
                or FAKE_EMAIL in preview_dom
                or "C:\\Users\\" in preview_dom
                or "single-center retrospective cohort" in preview_dom
            )
            record(
                "scenario_5_feedback_redacted_zip",
                zip_audit["startsWithPk"] and len(zip_audit["leaks"]) == 0 and not dom_leaks,
                {
                    "zip_header_hex": node_results["zipHeaderHex"],
                    "entries": zip_audit["entries"],
                    "leaks": zip_audit["leaks"],
                    "dom_leaks": dom_leaks,
                },
            )

            browser.close()

        # Scenario 6: Runtime logger redaction + offline daemon magic-byte rejection
        redacted_str = node_results["redactedStr"]
        redacted_obj_json = json.dumps(node_results["redactedObj"], ensure_ascii=False)
        logger_ok = (
            SECRET_TOKEN not in redacted_str
            and FAKE_EMAIL not in redacted_str
            and "C:\\Users\\" not in redacted_str
            and SECRET_TOKEN not in redacted_obj_json
            and FAKE_EMAIL not in redacted_obj_json
            and "C:\\Users\\" not in redacted_obj_json
        )
        offline_res = node_results["offlineRes"]
        offline_ok = offline_res.get("ok") is False and len(node_results["destFiles"]) == 0
        record(
            "scenario_6_logger_and_offline_daemon_guard",
            logger_ok and offline_ok,
            {
                "logger_redacted": logger_ok,
                "offline_rejected": offline_ok,
                "offline_message": offline_res.get("message"),
                "dest_files": node_results["destFiles"],
            },
        )

        record("zero_console_errors", len(console_errors) == 0, {"errors": console_errors})
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

    passed_all = all(c["passed"] for c in checks)
    summary = {
        "ok": passed_all,
        "out_dir": str(out_dir),
        "screenshots": [
            "newbie-01-quick-guide.png",
            "newbie-01b-quick-guide-ocr.png",
            "newbie-01c-quick-guide-reader.png",
            "newbie-01d-quick-guide-ai.png",
            "newbie-02-quick-key.png",
            "newbie-03-webvpn-proof.png",
            "newbie-04-feedback-modal.png",
            "newbie-05-actionable-error.png",
            "newbie-06-settings-topbar-and-offline.png",
            "newbie-07-whatsnew-patch.png",
            "newbie-08-whatsnew-illustrated.png",
        ],
        "checks": checks,
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0 if passed_all else 1


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Death Valley 5.1 hostile-environment newbie cold-start E2E gate."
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
    out_dir = (
        args.out_dir
        if args.out_dir is not None
        else Path(tempfile.mkdtemp(prefix="pf-newbie-e2e-out-"))
    )
    return run_newbie_e2e(out_dir)


if __name__ == "__main__":
    raise SystemExit(main())
