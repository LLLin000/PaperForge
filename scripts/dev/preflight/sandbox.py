"""Ephemeral isolated sandbox, local mock LLM server, and Obsidian CDP launcher.

Guarantees:
1. Golden vaults under `.pf-qa-vaults/golden/` are NEVER mutated — pre/post
   SHA-256 manifest checks run in `VaultSandbox.__enter__` / `__exit__`.
2. Pre-existing user `Obsidian.exe` PIDs are recorded before launch and NEVER
   signaled or terminated.
3. Every spawned `Obsidian.exe` / companion process runs inside an isolated
   `--user-data-dir`, isolated `PAPERFORGE_HOME`, and disposable vault clone
   under `target/_preflight_run/<run_id>/<vault_name>/`.
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import threading
import time
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from playwright.sync_api import Browser, Page, Playwright, sync_playwright

from .golden_vaults import (
    GOLDEN_ROOT,
    REPO_ROOT,
    TOKEN_MOCK_LLM_URL,
    TOKEN_VAULT_ROOT,
    TOKEN_ZOTERO_DIR,
    compute_dir_manifest_sha,
    ensure_golden_vaults,
)

PLUGIN_DIST_DIR = REPO_ROOT / "paperforge" / "plugin"
DEFAULT_OBSIDIAN_EXE = Path(
    os.environ.get("OBSIDIAN_EXE")
    or shutil.which("Obsidian")
    or str(Path.home() / "AppData" / "Local" / "Programs" / "obsidian" / "Obsidian.exe")
)
if not DEFAULT_OBSIDIAN_EXE.is_file():
    for _cand in (
        Path("D:/programs/Obsidian/Obsidian.exe"),
        Path("C:/Program Files/Obsidian/Obsidian.exe"),
    ):
        if _cand.is_file():
            DEFAULT_OBSIDIAN_EXE = _cand
            break
DEFAULT_DAEMON_DEBUG = (
    REPO_ROOT / "crates" / "paperforge-daemon" / "target" / "debug" / "paperforge-daemon.exe"
)
DEFAULT_USER_PF_BIN = Path.home() / ".paperforge" / "bin"
DEFAULT_MODELS_DIR = Path.home() / ".paperforge" / "models"
SANDBOX_BASE_DIR = REPO_ROOT / "target" / "_preflight_run"

MOCK_ZH_TRANSLATION = "肩袖修复术后骨溶解临床结局系统评价与荟萃分析。"


# ---------------------------------------------------------------------------
# Process Safety Helpers (NEVER touch baseline Obsidian.exe PIDs)
# ---------------------------------------------------------------------------


def list_obsidian_pids() -> set[int]:
    """Return PIDs of all currently running `Obsidian.exe` processes."""
    if os.name == "nt":
        try:
            proc = subprocess.run(
                [
                    "pwsh",
                    "-NoProfile",
                    "-Command",
                    "(Get-Process -Name Obsidian -ErrorAction SilentlyContinue).Id",
                ],
                capture_output=True,
                text=True,
                timeout=8.0,
                check=False,
            )
            pids: set[int] = set()
            for line in (proc.stdout or "").splitlines():
                line = line.strip()
                if line.isdigit():
                    pids.add(int(line))
            return pids
        except Exception:
            return set()
    try:
        proc = subprocess.run(
            ["pgrep", "-f", "obsidian"],
            capture_output=True,
            text=True,
            timeout=5.0,
            check=False,
        )
        return {int(ln.strip()) for ln in (proc.stdout or "").splitlines() if ln.strip().isdigit()}
    except Exception:
        return set()


def _kill_pid_tree(pid: int) -> None:
    if pid <= 0:
        return
    if os.name == "nt":
        subprocess.run(
            ["taskkill", "/PID", str(pid), "/T", "/F"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=10.0,
            check=False,
        )
    else:
        try:
            os.kill(pid, 15)
        except OSError:
            pass


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _wait_cdp_ready(port: int, timeout_s: float = 30.0) -> str:
    url = f"http://127.0.0.1:{port}/json/version"
    deadline = time.time() + timeout_s
    last_err = ""
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1.5) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                ws = data.get("webSocketDebuggerUrl")
                if ws:
                    return str(ws)
        except Exception as exc:  # noqa: BLE001
            last_err = str(exc)
        time.sleep(0.35)
    raise RuntimeError(f"CDP endpoint on port {port} did not become ready: {last_err}")


def _link_or_copy(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists():
        dst.unlink()
    try:
        os.link(src, dst)
    except OSError:
        shutil.copy2(src, dst)


# ---------------------------------------------------------------------------
# Local Mock OpenAI / Ollama Server
# ---------------------------------------------------------------------------


class LocalMockServer:
    """Lightweight `ThreadingHTTPServer` mocking Ollama + OpenAI endpoints."""

    def __init__(self) -> None:
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self.request_log: list[dict[str, Any]] = []
        self._lock = threading.Lock()

    @property
    def base_url(self) -> str:
        if self._server is None:
            raise RuntimeError("LocalMockServer is not started")
        host, port = self._server.server_address[:2]
        return f"http://{host}:{port}"

    @property
    def v1_url(self) -> str:
        return f"{self.base_url}/v1"

    def start(self) -> "LocalMockServer":
        if self._server is not None:
            return self
        parent = self

        class _Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def _send_json(self, code: int, payload: dict[str, Any]) -> None:
                raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(raw)

            def _record(self, method: str, auth: str, body_len: int) -> None:
                with parent._lock:
                    parent.request_log.append(
                        {
                            "method": method,
                            "path": self.path,
                            "auth": auth,
                            "body_len": body_len,
                        }
                    )

            def do_GET(self) -> None:  # noqa: N802
                auth = self.headers.get("Authorization", "")
                self._record("GET", auth, 0)
                clean_path = self.path.split("?", 1)[0]
                if clean_path == "/v1/models":
                    if "invalid-key" in auth or "sk-invalid" in auth:
                        self._send_json(
                            401,
                            {
                                "error": {
                                    "message": "Invalid API key provided (401 Unauthorized)",
                                    "type": "invalid_request_error",
                                    "code": "invalid_api_key",
                                }
                            },
                        )
                        return
                    self._send_json(
                        200,
                        {
                            "object": "list",
                            "data": [
                                {"id": "hy-mt2-translate:latest", "object": "model"},
                                {"id": "deepseek-chat", "object": "model"},
                            ],
                        },
                    )
                    return
                if clean_path == "/api/tags":
                    self._send_json(
                        200,
                        {
                            "models": [
                                {
                                    "name": "hy-mt2-translate:latest",
                                    "model": "hy-mt2-translate:latest",
                                },
                                {"name": "deepseek-chat", "model": "deepseek-chat"},
                            ]
                        },
                    )
                    return
                self._send_json(404, {"error": {"message": f"Unknown path: {clean_path}"}})

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length", "0") or 0)
                if length > 0:
                    _ = self.rfile.read(length)
                auth = self.headers.get("Authorization", "")
                self._record("POST", auth, length)
                clean_path = self.path.split("?", 1)[0]
                if clean_path.endswith("/chat/completions"):
                    if "invalid-key" in auth.lower():
                        self._send_json(
                            401,
                            {
                                "error": {
                                    "message": "Incorrect API key provided: invalid-key.",
                                    "type": "invalid_request_error",
                                    "code": "invalid_api_key",
                                }
                            },
                        )
                        return
                    self._send_json(
                        200,
                        {
                            "id": "mock",
                            "object": "chat.completion",
                            "model": "hy-mt2-translate:latest",
                            "choices": [
                                {
                                    "index": 0,
                                    "message": {
                                        "role": "assistant",
                                        "content": MOCK_ZH_TRANSLATION,
                                    },
                                    "finish_reason": "stop",
                                }
                            ],
                        },
                    )
                    return
                self._send_json(404, {"error": {"message": f"Unknown path: {clean_path}"}})

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self._thread = threading.Thread(
            target=self._server.serve_forever,
            name="pf-preflight-mock-llm",
            daemon=True,
        )
        self._thread.start()
        return self

    def stop(self) -> None:
        if self._server is not None:
            try:
                self._server.shutdown()
                self._server.server_close()
            except Exception:
                pass
            self._server = None
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            self._thread = None

    def __enter__(self) -> "LocalMockServer":
        return self.start()

    def __exit__(self, *_: Any) -> None:
        self.stop()


# ---------------------------------------------------------------------------
# Obsidian CDP Session
# ---------------------------------------------------------------------------


class ObsidianSession:
    """Handle to a single isolated `Obsidian.exe` process attached via CDP."""

    def __init__(
        self,
        sandbox: "VaultSandbox",
        playwright: Playwright,
        browser: Browser,
        page: Page,
        proc: subprocess.Popen[Any],
        port: int,
        baseline_pids: set[int],
    ) -> None:
        self.sandbox = sandbox
        self._pw = playwright
        self.browser = browser
        self.page = page
        self.proc = proc
        self.port = port
        self.baseline_pids = set(baseline_pids)
        self.spawned_pids: set[int] = {proc.pid}
        self.console_errors: list[str] = []
        self.page_errors: list[str] = []
        self._closed = False
        self._attach_listeners(page)

    def _attach_listeners(self, page: Page) -> None:
        def _on_console(msg: Any) -> None:
            try:
                if msg.type == "error":
                    self.console_errors.append(str(msg.text))
            except Exception:
                pass

        def _on_pageerror(err: Any) -> None:
            self.page_errors.append(str(err))

        page.on("console", _on_console)
        page.on("pageerror", _on_pageerror)

    def refresh_spawned_pids(self) -> set[int]:
        """Record any newly spawned `Obsidian.exe` PIDs NOT in baseline."""
        now_pids = list_obsidian_pids()
        new_pids = now_pids - self.baseline_pids
        self.spawned_pids |= new_pids
        return set(self.spawned_pids)

    def set_viewport(self, width: int, height: int) -> None:
        """Resize the isolated Obsidian window cleanly."""
        try:
            cdp = self.page.context.new_cdp_session(self.page)
            win = cdp.send("Browser.getWindowForTarget")
            win_id = win.get("windowId")
            if win_id is not None:
                cdp.send(
                    "Browser.setWindowBounds",
                    {
                        "windowId": win_id,
                        "bounds": {
                            "width": int(width),
                            "height": int(height),
                            "windowState": "normal",
                        },
                    },
                )
            cdp.detach()
        except Exception:
            pass
        try:
            self.page.set_viewport_size({"width": int(width), "height": int(height)})
        except Exception:
            pass

    def kill_sandbox_daemon(self) -> int:
        """Kill ONLY `paperforge-daemon.exe` processes owned by THIS sandbox."""
        killed = 0
        marker = str(self.sandbox.sandbox_root).replace("/", "\\").lower()
        bin_marker = str(self.sandbox.bin_dir).replace("/", "\\").lower()
        if os.name == "nt":
            try:
                ps = (
                    "Get-CimInstance Win32_Process -Filter \"Name='paperforge-daemon.exe'\" "
                    "| Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress"
                )
                out = subprocess.check_output(
                    ["pwsh", "-NoProfile", "-Command", ps],
                    text=True,
                    timeout=10,
                    stderr=subprocess.DEVNULL,
                ).strip()
                if out:
                    rows = json.loads(out)
                    if isinstance(rows, dict):
                        rows = [rows]
                    for row in rows:
                        pid = int(row.get("ProcessId") or 0)
                        exe = str(row.get("ExecutablePath") or "").replace("/", "\\").lower()
                        cmd = str(row.get("CommandLine") or "").replace("/", "\\").lower()
                        if pid > 0 and (
                            marker in exe or marker in cmd or bin_marker in exe or bin_marker in cmd
                        ):
                            subprocess.run(
                                ["taskkill", "/F", "/PID", str(pid)],
                                stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL,
                                timeout=5,
                            )
                            killed += 1
            except Exception:
                pass
        return killed
        time.sleep(0.25)

    def set_theme(self, theme: str) -> None:
        """Switch Obsidian theme (`'light'` or `'dark'`) deterministically."""
        target = "obsidian" if theme == "dark" else "moonstone"
        self.page.evaluate(
            """(themeName) => {
                if (window.app && typeof window.app.changeTheme === 'function') {
                    window.app.changeTheme(themeName);
                }
                const isDark = themeName === 'obsidian';
                document.body.classList.toggle('theme-dark', isDark);
                document.body.classList.toggle('theme-light', !isDark);
            }""",
            target,
        )
        time.sleep(0.25)

    def restart_obsidian(
        self,
        width: int = 1280,
        height: int = 820,
        timeout_s: float = 35.0,
    ) -> "ObsidianSession":
        """Close ONLY spawned Obsidian PIDs and relaunch on the SAME sandbox vault."""
        self.close()
        time.sleep(0.6)
        new_sess = self.sandbox.launch_obsidian(width=width, height=height, timeout_s=timeout_s)
        self.sandbox._session = new_sess
        return new_sess

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self.refresh_spawned_pids()
        except Exception:
            pass
        try:
            self.browser.close()
        except Exception:
            pass
        try:
            self._pw.stop()
        except Exception:
            pass
        # Terminate root spawned process tree first
        _kill_pid_tree(self.proc.pid)
        # Ensure any remaining strictly-spawned Obsidian PIDs exit without touching baseline
        for pid in sorted(self.spawned_pids):
            if pid not in self.baseline_pids:
                _kill_pid_tree(pid)
        try:
            self.proc.wait(timeout=4.0)
        except Exception:
            pass


# ---------------------------------------------------------------------------
# Ephemeral Vault Sandbox Context Manager
# ---------------------------------------------------------------------------


def _replace_tokens_in_file(path: Path, replacements: dict[str, str]) -> None:
    if not path.is_file():
        return
    txt = path.read_text(encoding="utf-8")
    orig = txt
    for token, value in replacements.items():
        # Always escape backslashes when writing inside JSON files
        if path.suffix.lower() == ".json":
            json_escaped = json.dumps(value)[1:-1]
            txt = txt.replace(token, json_escaped)
        else:
            txt = txt.replace(token, value)
    if txt != orig:
        path.write_text(txt, encoding="utf-8")


class VaultSandbox:
    """Isolated ephemeral clone of a golden vault + mock LLM + companion bins.

    Usage:
        with VaultSandbox("03-power-researcher") as sb:
            session = sb.launch_obsidian(width=1280, height=820)
            ...
            session = sb.restart_obsidian()
    """

    def __init__(
        self,
        vault_name_or_path: str | Path,
        *,
        obsidian_exe: Path | None = None,
        plugin_dist_dir: Path | None = None,
        daemon_bin: Path | None = None,
        user_bin_dir: Path | None = None,
        models_dir: Path | None = None,
        include_trans_bin: bool | None = None,
        keep_sandbox: bool = False,
        run_id: str | None = None,
    ) -> None:
        self._source_spec = vault_name_or_path
        self.obsidian_exe = Path(obsidian_exe) if obsidian_exe else DEFAULT_OBSIDIAN_EXE
        self.plugin_dist_dir = Path(plugin_dist_dir) if plugin_dist_dir else PLUGIN_DIST_DIR
        self.daemon_bin = Path(daemon_bin) if daemon_bin else DEFAULT_DAEMON_DEBUG
        self.user_bin_dir = Path(user_bin_dir) if user_bin_dir else DEFAULT_USER_PF_BIN
        self.models_dir = Path(models_dir) if models_dir else DEFAULT_MODELS_DIR
        self.keep_sandbox = keep_sandbox
        self.run_id = run_id or uuid.uuid4().hex[:10]

        self.vault_name: str = ""
        self.golden_dir: Path = Path()
        self.sandbox_root: Path = Path()
        self.vault_dir: Path = Path()
        self.zotero_dir: Path = Path()
        self.pf_home: Path = Path()
        self.userdata_dir: Path = Path()
        self.bin_dir: Path = Path()
        self.env: dict[str, str] = {}
        self.mock_server = LocalMockServer()
        self.pre_sha: str = ""
        self.post_sha: str = ""
        self.integrity_ok: bool = False
        self._include_trans_override = include_trans_bin
        self._session: ObsidianSession | None = None
        self._baseline_pids: set[int] = set()

    def _resolve_golden_dir(self) -> tuple[str, Path]:
        if isinstance(self._source_spec, Path) or (
            isinstance(self._source_spec, str) and ("/" in self._source_spec or "\\" in self._source_spec)
        ):
            p = Path(self._source_spec).resolve()
            if not p.is_dir():
                raise FileNotFoundError(f"Golden vault path does not exist: {p}")
            return p.name, p
        name = str(self._source_spec)
        vaults = ensure_golden_vaults(rebuild=False)
        if name not in vaults:
            raise ValueError(f"Unknown golden vault '{name}'. Expected one of {list(vaults)}")
        return name, vaults[name]

    def _stage_companion_bins(self, include_trans: bool) -> dict[str, Path]:
        staged: dict[str, Path] = {}
        self.bin_dir.mkdir(parents=True, exist_ok=True)

        daemon_src = self.daemon_bin
        if not daemon_src.is_file():
            fallback = self.user_bin_dir / "paperforge-daemon.exe"
            if fallback.is_file():
                daemon_src = fallback
        if daemon_src.is_file():
            dst = self.bin_dir / "paperforge-daemon.exe"
            _link_or_copy(daemon_src, dst)
            staged["daemon"] = dst
            # Also seed pf_home/bin/native-daemon.json so fresh sandboxes know
            # the staged daemon version matches the workspace plugin manifest.
            manifest_path = self.plugin_dist_dir / "manifest.json"
            tag = "2.1.4"
            if manifest_path.is_file():
                try:
                    tag = str(json.loads(manifest_path.read_text(encoding="utf-8")).get("version") or tag)
                except Exception:
                    pass
            pf_bin = self.pf_home / "bin"
            pf_bin.mkdir(parents=True, exist_ok=True)
            (pf_bin / "native-daemon.json").write_text(
                json.dumps({"tag": tag, "path": str(dst)}, ensure_ascii=False),
                encoding="utf-8",
            )

        optional_bins = ["paperforge-embed.exe", "paperforge-fetch.exe"]
        if include_trans:
            optional_bins.append("paperforge-trans.exe")
        for exe_name in optional_bins:
            src = self.user_bin_dir / exe_name
            if src.is_file():
                dst = self.bin_dir / exe_name
                _link_or_copy(src, dst)
                key = exe_name.removeprefix("paperforge-").removesuffix(".exe")
                staged[key] = dst

        # Link fonts directory next to paperforge-trans.exe when present
        fonts_src = self.user_bin_dir / "fonts"
        fonts_dst = self.bin_dir / "fonts"
        if include_trans and fonts_src.is_dir() and not fonts_dst.exists():
            try:
                shutil.copytree(fonts_src, fonts_dst)
            except Exception:
                pass
        return staged

    def __enter__(self) -> "VaultSandbox":
        self.vault_name, self.golden_dir = self._resolve_golden_dir()
        self.pre_sha = compute_dir_manifest_sha(self.golden_dir)

        self.sandbox_root = SANDBOX_BASE_DIR / self.run_id / self.vault_name
        if self.sandbox_root.exists():
            shutil.rmtree(self.sandbox_root, ignore_errors=True)
        shutil.copytree(self.golden_dir, self.sandbox_root)

        self.vault_dir = self.sandbox_root / "vault"
        self.zotero_dir = self.sandbox_root / "zotero"
        self.pf_home = self.sandbox_root / "pf_home"
        self.userdata_dir = self.sandbox_root / "userdata"
        self.bin_dir = self.sandbox_root / "bin"

        self.vault_dir.mkdir(parents=True, exist_ok=True)
        self.zotero_dir.mkdir(parents=True, exist_ok=True)
        self.pf_home.mkdir(parents=True, exist_ok=True)
        self.userdata_dir.mkdir(parents=True, exist_ok=True)

        self.mock_server.start()

        replacements = {
            TOKEN_VAULT_ROOT: str(self.vault_dir),
            TOKEN_ZOTERO_DIR: str(self.zotero_dir),
            TOKEN_MOCK_LLM_URL: self.mock_server.base_url,
        }
        for rel in (
            Path("paperforge.json"),
            Path(".obsidian") / "plugins" / "paperforge" / "data.json",
            Path(".paperforge") / "state" / "formal-library.json",
        ):
            _replace_tokens_in_file(self.vault_dir / rel, replacements)

        # Always refresh plugin artifacts from current workspace build
        plug_dst = self.vault_dir / ".obsidian" / "plugins" / "paperforge"
        plug_dst.mkdir(parents=True, exist_ok=True)
        for fname in ("main.js", "manifest.json", "styles.css"):
            src = self.plugin_dist_dir / fname
            if src.is_file():
                shutil.copy2(src, plug_dst / fname)

        include_trans = (
            self._include_trans_override
            if self._include_trans_override is not None
            else (self.vault_name != "04-fault-and-update")
        )
        staged = self._stage_companion_bins(include_trans=include_trans)

        env = os.environ.copy()
        # Keep loopback mock LLM traffic strictly off system proxies (Clash/etc.)
        no_proxy_items = [
            s.strip()
            for s in (env.get("NO_PROXY") or env.get("no_proxy") or "").split(",")
            if s.strip()
        ]
        for host in ("127.0.0.1", "localhost", "::1"):
            if host not in no_proxy_items:
                no_proxy_items.append(host)
        no_proxy_val = ",".join(no_proxy_items)
        env["NO_PROXY"] = no_proxy_val
        env["no_proxy"] = no_proxy_val
        # Isolate from user's cloud API keys / OCR endpoints
        for leak_key in list(env.keys()):
            if leak_key.startswith(("PADDLEOCR_", "DEEPSEEK_", "SILICONFLOW_", "OPENAI_", "PAPERFORGE_TRANS_API_KEY")):
                env.pop(leak_key, None)
        env["PAPERFORGE_HOME"] = str(self.pf_home)
        env["ZOTERO_DATA_DIR"] = str(self.zotero_dir)
        env["PAPERFORGE_ZOTERO_DATA_DIR"] = str(self.zotero_dir)
        if "daemon" in staged:
            env["PAPERFORGE_DAEMON_BIN"] = str(staged["daemon"])
            env["PAPERFORGE_NATIVE_DAEMON_PATH"] = str(staged["daemon"])
        else:
            env.pop("PAPERFORGE_DAEMON_BIN", None)
            env.pop("PAPERFORGE_NATIVE_DAEMON_PATH", None)
        if "embed" in staged:
            env["PAPERFORGE_EMBED_BIN"] = str(staged["embed"])
        else:
            env.pop("PAPERFORGE_EMBED_BIN", None)
        if "fetch" in staged:
            env["PAPERFORGE_FETCH_BIN"] = str(staged["fetch"])
        else:
            env.pop("PAPERFORGE_FETCH_BIN", None)
        # Strip EVERY PATH directory that holds `.paperforge` OR a host `paperforge-trans` binary
        # (e.g. legacy Python Scripts / cargo bin) when trans is intentionally omitted (Vault 4).
        if "trans" not in staged and "PATH" in env:
            parts: list[str] = []
            for p in env["PATH"].split(os.pathsep):
                norm = p.replace("/", "\\").lower()
                if ".paperforge" in norm:
                    continue
                p_dir = Path(p)
                if p_dir.is_dir() and (
                    (p_dir / "paperforge-trans.exe").is_file()
                    or (p_dir / "paperforge-trans").is_file()
                ):
                    continue
                parts.append(p)
            env["PATH"] = os.pathsep.join(parts)
        if include_trans and "trans" in staged:
            env["PAPERFORGE_TRANS_BIN"] = str(staged["trans"])
        else:
            env.pop("PAPERFORGE_TRANS_BIN", None)
        if self.models_dir.is_dir():
            env["PAPERFORGE_MODELS_DIR"] = str(self.models_dir)
        self.env = env
        return self

    def inject_css_snippet(self, name: str, css: str, enabled: bool = True) -> Path:
        """Install (and optionally enable) an Obsidian CSS snippet inside this sandbox."""
        snippets_dir = self.vault_dir / ".obsidian" / "snippets"
        snippets_dir.mkdir(parents=True, exist_ok=True)
        fname = name if name.endswith(".css") else f"{name}.css"
        snippet_id = fname[:-4]
        out = snippets_dir / fname
        out.write_text(css, encoding="utf-8")
        app_path = self.vault_dir / ".obsidian" / "appearance.json"
        app_cfg: dict[str, Any] = {}
        if app_path.is_file():
            try:
                app_cfg = json.loads(app_path.read_text(encoding="utf-8"))
            except Exception:
                app_cfg = {}
        enabled_list = list(app_cfg.get("enabledCssSnippets") or [])
        if enabled and snippet_id not in enabled_list:
            enabled_list.append(snippet_id)
        elif not enabled and snippet_id in enabled_list:
            enabled_list.remove(snippet_id)
        app_cfg["enabledCssSnippets"] = enabled_list
        app_path.write_text(json.dumps(app_cfg, indent=2), encoding="utf-8")
        return out

    def _prepare_userdata(self) -> None:
        self.userdata_dir.mkdir(parents=True, exist_ok=True)
        ob_json = {
            "vaults": {
                f"pfpreflight{self.run_id[:6]}": {
                    "path": str(self.vault_dir),
                    "ts": int(time.time() * 1000),
                    "open": True,
                }
            },
            "openSchemes": {"zotero": True},
            "cli": False,
        }
        (self.userdata_dir / "obsidian.json").write_text(
            json.dumps(ob_json, ensure_ascii=False), encoding="utf-8"
        )

    def _find_obsidian_page(self, pages: list[Page]) -> Page:
        for pg in pages:
            try:
                if "index.html" in pg.url or "obsidian" in pg.url:
                    return pg
            except Exception:
                pass
        return pages[0]

    def _dismiss_trust_modal(self, page: Page) -> None:
        for _ in range(16):
            ready = page.evaluate("() => Boolean(window.app?.plugins?.plugins?.paperforge)")
            if ready:
                return
            for sel in (
                "button:has-text('Trust author')",
                "button:has-text('信任作者')",
                "button:has-text('Turn on community plugins')",
                "button:has-text('开启第三方插件')",
            ):
                loc = page.locator(sel)
                try:
                    if loc.count() > 0 and loc.first.is_visible():
                        loc.first.click()
                        time.sleep(0.4)
                        break
                except Exception:
                    pass
            time.sleep(0.4)

    def launch_obsidian(
        self,
        width: int = 1280,
        height: int = 820,
        timeout_s: float = 35.0,
    ) -> ObsidianSession:
        """Launch isolated `Obsidian.exe` detached and attach via Playwright CDP."""
        if not self.obsidian_exe.is_file():
            raise FileNotFoundError(f"Obsidian executable not found: {self.obsidian_exe}")

        self._baseline_pids = list_obsidian_pids()
        self._prepare_userdata()
        port = _free_port()
        cmd = [
            str(self.obsidian_exe),
            f"--user-data-dir={self.userdata_dir}",
            f"--remote-debugging-port={port}",
            "--no-first-run",
            f"--window-size={int(width)},{int(height)}",
        ]
        proc = subprocess.Popen(
            cmd,
            env=self.env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

        pw: Playwright | None = None
        browser: Browser | None = None
        try:
            ws_url = _wait_cdp_ready(port, timeout_s=timeout_s)
            pw = sync_playwright().start()
            browser = pw.chromium.connect_over_cdp(ws_url)
            ctx = browser.contexts[0] if browser.contexts else browser.new_context()
            deadline = time.time() + timeout_s
            while not ctx.pages and time.time() < deadline:
                time.sleep(0.25)
            if not ctx.pages:
                raise RuntimeError("Obsidian CDP exposed no browser pages")
            page = self._find_obsidian_page(ctx.pages)
            page.wait_for_load_state("domcontentloaded", timeout=int(timeout_s * 1000))
            self._dismiss_trust_modal(page)
            page.wait_for_function(
                "() => Boolean(window.app && window.app.plugins && window.app.plugins.plugins && window.app.plugins.plugins.paperforge)",
                timeout=int(timeout_s * 1000),
            )
            sess = ObsidianSession(
                sandbox=self,
                playwright=pw,
                browser=browser,
                page=page,
                proc=proc,
                port=port,
                baseline_pids=self._baseline_pids,
            )
            sess.refresh_spawned_pids()
            sess.set_viewport(width, height)
            self._session = sess
            return sess
        except Exception:
            if browser is not None:
                try:
                    browser.close()
                except Exception:
                    pass
            if pw is not None:
                try:
                    pw.stop()
                except Exception:
                    pass
            _kill_pid_tree(proc.pid)
            raise

    def restart_obsidian(
        self,
        width: int = 1280,
        height: int = 820,
        timeout_s: float = 35.0,
    ) -> ObsidianSession:
        """Restart the isolated `Obsidian.exe` session on the SAME sandbox vault."""
        if self._session is not None:
            self._session.close()
            self._session = None
            time.sleep(0.6)
        return self.launch_obsidian(width=width, height=height, timeout_s=timeout_s)

    def _cleanup_sandbox_dir(self) -> None:
        if self.keep_sandbox or not self.sandbox_root.exists():
            return
        for attempt in range(6):
            try:
                shutil.rmtree(self.sandbox_root)
                break
            except OSError:
                time.sleep(0.35 * (attempt + 1))
        # Clean empty run_id parent directory if nothing remains
        run_parent = self.sandbox_root.parent
        try:
            if run_parent.is_dir() and not any(run_parent.iterdir()):
                run_parent.rmdir()
        except OSError:
            pass

    def __exit__(self, *_: Any) -> None:
        try:
            if self._session is not None:
                self._session.close()
                self._session = None
        finally:
            try:
                self.mock_server.stop()
            finally:
                self._cleanup_sandbox_dir()
                self.post_sha = compute_dir_manifest_sha(self.golden_dir)
                self.integrity_ok = self.post_sha == self.pre_sha
                if not self.integrity_ok:
                    raise AssertionError(
                        f"GOLDEN VAULT MUTATED! vault={self.vault_name} "
                        f"pre_sha={self.pre_sha} post_sha={self.post_sha}"
                    )
