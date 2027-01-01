#!/usr/bin/env python3
"""
L5 — REAL Official Obsidian Electron Desktop App + Playwright CDP E2E Gate.

ZERO Obsidian shims. ZERO mocked RPCs. ZERO fake plugins.
Boots the REAL official Obsidian Linux Electron binary under Xvfb with
`--remote-debugging-port`, installs our freshly built `main.js` + `styles.css` +
`manifest.json` into a real Obsidian vault alongside our freshly compiled
`paperforge-daemon` and SHA-256 verified 4 companion binaries, attaches
Playwright via CDP directly to the real Obsidian renderer window, and exercises:

  1. Real Obsidian plugin boot + Electron `child_process.spawn` -> real Rust
     `paperforge-daemon` + all 5 real engines + ZERO false Upgrade Modal on
     veteran v2 vault (`System/` + `exports/` + `paperforge.db`).
  2. Real Zotero WAL sync -> real Obsidian Bases core plugin opens
     `PaperForgeBasesView` inside a live Obsidian workspace leaf with real rows.
  3. Real Organizer CRUD (`orgFolderCreate`, `orgAssign`, `orgTree`) persisting
     through real SQLite + Base snapshot inside Obsidian.
  4. Real OCR Anti-Swallow (missing PaddleOCR token -> actionable error, never
     bare `exit code 1`) + Real Hermetic PaddleOCR cloud profile upload/poll +
     Real local `native_pdf` OCR via `paperforge-ocr-rs` + `libpdfium.so`.
  5. Real Obsidian Settings Tab (`app.setting.openTabById("paperforge")`),
     Real Companion Sidebar command, Real `plugin.openPaperPdf("NEW00973")`,
     and ZERO unhandled `pageerror` exceptions.
  6. `OBS-6` Real Obsidian Tab 6 (`kernel_storage`) Vault Health -> click
     「全面体检」 -> verify panel renders cleanly and archive any safe finding
     if present (or confirm healthy state) with zero `page_errors`.
  7. `OBS-7` Real Obsidian Search + Annotation Persistence -> `cli.search("Biofilm")`
     + `cli.addAnnotation("NEW00973", ...)` -> verify persists via `listAnnotations`
     with zero `page_errors`.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
PLUGIN_DIR = REPO_ROOT / "paperforge" / "plugin"
FIXTURES_PDF = REPO_ROOT / "fixtures" / "pdf"

sys.path.insert(0, str(REPO_ROOT / "scripts"))
from ci_real_e2e import HermeticWireServer, build_zotero_db, rm_tree_safe  # noqa: E402


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def wait_for_cdp(port: int, timeout_s: float = 45.0) -> list[dict[str, Any]]:
    deadline = time.time() + timeout_s
    last_err = ""
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=2.0) as r:
                targets = json.loads(r.read().decode("utf-8"))
                if isinstance(targets, list) and len(targets) > 0:
                    return targets
        except Exception as exc:
            last_err = str(exc)
        time.sleep(0.4)
    raise RuntimeError(f"Obsidian CDP on port {port} did not become ready within {timeout_s}s: {last_err}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--obsidian-bin", required=True, help="Path to extracted official Obsidian Linux binary")
    parser.add_argument("--daemon", required=True, help="Path to freshly compiled paperforge-daemon binary")
    parser.add_argument("--companions-home", required=True, help="Isolated HOME containing .paperforge/bin/")
    parser.add_argument("--artifact-dir", default="", help="Optional directory to save screenshots & logs")
    args = parser.parse_args()

    obs_bin = Path(args.obsidian_bin).resolve()
    daemon_bin = Path(args.daemon).resolve()
    comp_home = Path(args.companions_home).resolve()
    art_dir = Path(args.artifact_dir).resolve() if args.artifact_dir else None
    if art_dir:
        art_dir.mkdir(parents=True, exist_ok=True)

    for label, p in [
        ("obsidian binary", obs_bin),
        ("paperforge-daemon", daemon_bin),
        ("plugin main.js", PLUGIN_DIR / "main.js"),
        ("plugin styles.css", PLUGIN_DIR / "styles.css"),
        ("plugin manifest.json", PLUGIN_DIR / "manifest.json"),
    ]:
        if not p.is_file():
            print(f"[FATAL] Missing {label}: {p}", file=sys.stderr)
            return 2

    from playwright.sync_api import sync_playwright

    work_root = Path(tempfile.mkdtemp(prefix="pf-real-obsidian-e2e-"))
    wire = HermeticWireServer()
    failures: list[str] = []
    obs_proc: subprocess.Popen[str] | None = None
    obs_log_path = work_root / "obsidian_stdout_stderr.log"

    def check(name: str, cond: bool, detail: str = "") -> None:
        tag = "PASS" if cond else "FAIL"
        print(f"[{tag}] {name}" + (f" :: {detail}" if detail else ""), flush=True)
        if not cond:
            failures.append(f"{name}: {detail}")

    try:
        # 1. Isolated HOME + XDG_CONFIG_HOME + real companion binaries + compiled daemon
        iso_home = work_root / "home"
        iso_bin = iso_home / ".paperforge" / "bin"
        iso_bin.mkdir(parents=True, exist_ok=True)
        src_bin = comp_home / ".paperforge" / "bin"
        for entry in src_bin.iterdir():
            dst = iso_bin / entry.name
            if entry.is_dir():
                shutil.copytree(entry, dst, dirs_exist_ok=True)
            else:
                shutil.copy2(entry, dst)
        live_daemon = iso_bin / "paperforge-daemon"
        shutil.copy2(daemon_bin, live_daemon)
        os.chmod(live_daemon, 0o755)

        keyring_file = work_root / "keyring.json"
        keyring_file.write_text("{}", encoding="utf-8")

        # 2. Seed Veteran v2 Obsidian Vault (with leftover System/ + exports/ + paperforge.db)
        vault = work_root / "PaperForgeVault"
        zdir = work_root / "zotero_data"
        (vault / ".paperforge" / "indexes").mkdir(parents=True, exist_ok=True)
        seed_conn = sqlite3.connect(str(vault / ".paperforge" / "indexes" / "paperforge.db"))
        seed_conn.execute("CREATE TABLE IF NOT EXISTS _meta (k TEXT PRIMARY KEY, v TEXT)")
        seed_conn.commit()
        seed_conn.close()
        (vault / "System" / "PaperForge").mkdir(parents=True, exist_ok=True)
        (vault / "exports").mkdir(parents=True, exist_ok=True)
        (vault / "exports" / "legacy.bib").write_text("@article{old, title={Old}}\n", encoding="utf-8")
        (vault / "paperforge.json").write_text(
            json.dumps(
                {
                    "schema_version": 2,
                    "vault_config": {
                        "system_dir": ".paperforge",
                        "resources_dir": "Resources",
                        "literature_dir": "Literature",
                    },
                    "zotero_source_mode": "sqlite",
                    "zotero_data_dir": str(zdir),
                    "zotero_selected_collections": '["Ortho"]',
                    "ocr_provider": "native_pdf",
                    "ocr_profile": "custom_cloud",
                    "paddleocr_job_url": f"http://127.0.0.1:{wire.port}/api/v2/ocr/jobs",
                    "mineru_api_url": f"http://127.0.0.1:{wire.port}/api/v4",
                    "local_embedding_enabled": False,
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        build_zotero_db(
            zdir,
            [
                ("EXST0001", "Biofilm Control With Figures", "Ortho", "ATT00001", FIXTURES_PDF / "with_figures.pdf"),
                ("NEW00973", "Disrupting Biofilm Tolerance Two Page", "Ortho", "ATT00973", FIXTURES_PDF / "two_page.pdf"),
                ("CJK00001", "中文文件名测试文献", "Ortho", "ATT00CJK", FIXTURES_PDF / "CJK_文件名.pdf"),
                ("CLD00001", "Cloud PaddleOCR Real Obsidian Paper", "Ortho", "ATT00CLD", FIXTURES_PDF / "two_page.pdf"),
            ],
        )

        # Seed a legacy broken unindented Bases/pf-inbox.base to verify startup auto-heal in real Obsidian
        (vault / "Bases").mkdir(parents=True, exist_ok=True)
        (vault / "Bases" / "pf-inbox.base").write_text(
            "# paperforge-managed: __pf_managed_inbox_v1__\n"
            "filters:\n"
            "and:\n"
            '- file.inFolder("Resources/Literature")\n'
            "views:\n"
            "- type: paperforge-table\n"
            'name: "pf-inbox"\n'
            "order:\n"
            "- title\n",
            encoding="utf-8",
        )

        # 3. Install REAL built plugin (`main.js`, `styles.css`, `manifest.json`) into `.obsidian/plugins/paperforge/`
        obs_dir = vault / ".obsidian"
        plugin_dest = obs_dir / "plugins" / "paperforge"
        plugin_dest.mkdir(parents=True, exist_ok=True)
        shutil.copy2(PLUGIN_DIR / "main.js", plugin_dest / "main.js")
        shutil.copy2(PLUGIN_DIR / "styles.css", plugin_dest / "styles.css")
        shutil.copy2(PLUGIN_DIR / "manifest.json", plugin_dest / "manifest.json")
        (plugin_dest / "data.json").write_text(
            json.dumps(
                {
                    "language": "zh",
                    "zotero_source_mode": "sqlite",
                    "zotero_data_dir": str(zdir),
                    "zotero_selected_collections": ["Ortho"],
                    "ocr_provider": "native_pdf",
                    "local_embedding_enabled": False,
                    "onboardingCompleted": True,
                    "_setup_complete": True,
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        (obs_dir / "community-plugins.json").write_text(json.dumps(["paperforge"]), encoding="utf-8")
        (obs_dir / "app.json").write_text(json.dumps({"safeMode": False, "restrictedMode": False}), encoding="utf-8")
        (obs_dir / "core-plugins.json").write_text(
            json.dumps({"file-explorer": True, "global-search": True, "switcher": True, "bases": True}),
            encoding="utf-8",
        )

        # 4. Pre-seed Obsidian global config (`obsidian.json`) so it opens our vault directly
        xdg_config = iso_home / ".config"
        obs_cfg_dir = xdg_config / "obsidian"
        obs_cfg_dir.mkdir(parents=True, exist_ok=True)
        (obs_cfg_dir / "obsidian.json").write_text(
            json.dumps(
                {
                    "vaults": {
                        "pfrealvault0001": {
                            "path": str(vault),
                            "ts": int(time.time() * 1000),
                            "open": True,
                        }
                    },
                    "frame": "native",
                },
                indent=2,
            ),
            encoding="utf-8",
        )

        # 5. Launch REAL official Obsidian Electron under Xvfb with CDP enabled
        cdp_port = find_free_port()
        env = os.environ.copy()
        env["HOME"] = str(iso_home)
        env["XDG_CONFIG_HOME"] = str(xdg_config)
        env["XDG_CACHE_HOME"] = str(iso_home / ".cache")
        env["XDG_DATA_HOME"] = str(iso_home / ".local" / "share")
        env["PAPERFORGE_HOME"] = str(iso_home / ".paperforge")
        env["PAPERFORGE_NATIVE_DAEMON_PATH"] = str(live_daemon)
        env["PAPERFORGE_TEST_KEYRING_FILE"] = str(keyring_file)
        env["ELECTRON_DISABLE_SECURITY_WARNINGS"] = "true"
        for k in ["PADDLEOCR_ACCESS_TOKEN", "PADDLEOCR_API_TOKEN", "PADDLEOCR_API_KEY", "MINERU_API_KEY"]:
            env.pop(k, None)

        cmd = [
            "xvfb-run",
            "-a",
            "--server-args=-screen 0 1440x900x24",
            str(obs_bin),
            "--no-sandbox",
            "--disable-gpu",
            "--disable-dev-shm-usage",
            f"--remote-debugging-port={cdp_port}",
            f"--user-data-dir={obs_cfg_dir}",
        ]
        log_fh = obs_log_path.open("w", encoding="utf-8")
        obs_proc = subprocess.Popen(cmd, stdout=log_fh, stderr=subprocess.STDOUT, env=env, text=True)

        targets = wait_for_cdp(cdp_port, timeout_s=45.0)
        print(f"[INFO] Real Obsidian CDP online on :{cdp_port} ({len(targets)} targets)", flush=True)

        page_errors: list[str] = []
        with sync_playwright() as p:
            browser = p.chromium.connect_over_cdp(f"http://127.0.0.1:{cdp_port}")

            # Wait for Obsidian's vault renderer window (where `window.app?.plugins` exists)
            page = None
            deadline = time.time() + 45.0
            while time.time() < deadline and page is None:
                for ctx in browser.contexts:
                    for candidate in ctx.pages:
                        try:
                            has_app = candidate.evaluate("() => Boolean(window.app && window.app.plugins)")
                            if has_app:
                                page = candidate
                                break
                        except Exception:
                            pass
                    if page is not None:
                        break
                if page is None:
                    time.sleep(0.5)

            if page is None:
                raise RuntimeError("Obsidian launched but no vault renderer page with window.app.plugins appeared")

            page.on("pageerror", lambda e: page_errors.append(str(e)))

            # If Obsidian shows the first-time "Trust author and enable plugins" modal, click Trust or enable cleanly
            boot_state: dict[str, Any] = {}
            for _ in range(30):
                boot_state = page.evaluate(
                    """async () => {
                        const a = window.app;
                        // Dismiss trust modal if present (Obsidian 1.16.2 button is not always .mod-cta)
                        const btns = Array.from(document.querySelectorAll(".modal button, button.mod-cta, button"));
                        for (const b of btns) {
                            const txt = (b.textContent || "").trim().toLowerCase();
                            if (
                                txt.includes("trust author") ||
                                txt.includes("trust") ||
                                txt.includes("信任") ||
                                txt.includes("turn on") ||
                                txt.includes("开启")
                            ) {
                                b.click();
                                break;
                            }
                        }
                        if (!a.plugins.getPlugin("paperforge")) {
                            try {
                                if (typeof a.plugins.loadManifests === "function" && !a.plugins.manifests?.paperforge) {
                                    await a.plugins.loadManifests();
                                }
                                if (typeof a.plugins.setEnable === "function") {
                                    await a.plugins.setEnable(true);
                                }
                                if (!a.plugins.enabledPlugins.has("paperforge")) {
                                    await a.plugins.enablePluginAndSave("paperforge");
                                } else if (typeof a.plugins.loadPlugin === "function") {
                                    await a.plugins.loadPlugin("paperforge");
                                }
                            } catch (e) {}
                        }
                        const pl = a.plugins.getPlugin("paperforge");
                        return {
                            enabled: a.plugins.enabledPlugins.has("paperforge"),
                            has_manifest: Boolean(a.plugins.manifests?.paperforge),
                            has_plugin: Boolean(pl),
                            has_client: Boolean(pl && typeof pl.getClient === "function"),
                        };
                    }"""
                )
                if boot_state.get("enabled") and boot_state.get("has_plugin") and boot_state.get("has_client"):
                    break
                time.sleep(1.0)
            if not (boot_state.get("enabled") and boot_state.get("has_plugin") and boot_state.get("has_client")):
                raise RuntimeError(f"PaperForge plugin did not become ready in Obsidian within 30s: {boot_state}")

            # Give startup checks (including upgrade check) 2s to settle so we catch any false modal
            time.sleep(2.0)

            # ── OBS-1: Real Obsidian Plugin Boot + 5 Real Engines + Zero False Upgrade Modal ──
            obs1 = page.evaluate(
                """async () => {
                    const pl = window.app.plugins.getPlugin("paperforge");
                    const cli = pl.getClient();
                    const health = await cli.daemonHealth();
                    const ks = await cli.kernelState();
                    const plan = await cli.vaultUpgradePlan();
                    const hasUpgradeModal = Boolean(
                        document.querySelector(".pf-upgrade-modal, [data-pf-testid='upgrade-modal']")
                    );
                    return {
                        plugin_version: pl.manifest?.version,
                        health,
                        caps: ks?.engine_capabilities || null,
                        needs_upgrade: plan?.provenance?.needs_upgrade,
                        prov_state: plan?.provenance?.state,
                        hasUpgradeModal,
                    };
                }"""
            )
            caps = obs1.get("caps") or {}
            embed_cap = caps.get("embed") or {}
            embed_discovered = embed_cap.get("binary_available") is True or embed_cap.get("available") is True
            check(
                "OBS-1 Real Obsidian loads PaperForge + real daemon + 5 engines + zero false upgrade modal",
                obs1.get("health", {}).get("ok") is True
                and obs1.get("health", {}).get("backend") == "rust-native"
                and all((caps.get(k) or {}).get("available") is True for k in ["daemon", "ground", "trans", "fetch"])
                and embed_discovered
                and obs1.get("needs_upgrade") is False
                and obs1.get("hasUpgradeModal") is False,
                f"ver={obs1.get('plugin_version')} backend={obs1.get('health', {}).get('backend')} embed_bin={embed_cap.get('binary_available')} needs_upgrade={obs1.get('needs_upgrade')} modal={obs1.get('hasUpgradeModal')}",
            )

            # Dismiss PaperForge first-run welcome modal if shown (not an upgrade modal)
            page.evaluate(
                """() => {
                    const btns = Array.from(document.querySelectorAll("button"));
                    for (const b of btns) {
                        const t = (b.textContent || "").trim();
                        if (t === "稍后设置" || t === "Set up later" || t === "Later") b.click();
                    }
                }"""
            )
            time.sleep(0.5)

            # ── OBS-2: Real Zotero WAL Sync + Open Real Obsidian Bases Hub View ──
            obs2 = page.evaluate(
                """async () => {
                    const pl = window.app.plugins.getPlugin("paperforge");
                    const cli = pl.getClient();
                    await cli.sync();
                    cli.invalidateCache();
                    const snap = await cli.getBaseTableSnapshot();
                    if (typeof pl.refreshBaseSnapshot === "function") {
                        await pl.refreshBaseSnapshot();
                    }
                    // Wait for Obsidian's file watcher + metadataCache to index newly synced .md notes
                    for (let i = 0; i < 20; i++) {
                        if (window.app.vault.getMarkdownFiles().length >= 4) break;
                        await new Promise((r) => setTimeout(r, 200));
                    }
                    window.app.commands.executeCommandById("paperforge:paperforge-open-literature-base");
                    let rowCount = 0;
                    for (let i = 0; i < 20; i++) {
                        await new Promise((r) => setTimeout(r, 250));
                        rowCount = document.querySelectorAll(".pf-base-table tbody tr, tbody tr").length;
                        if (rowCount >= 4) break;
                    }
                    const pfBaseDom = Boolean(
                        document.querySelector(".pf-base-root, .pf-base-wrap, .pf-base-table, .bases-view")
                    );
                    const thCols = Array.from(document.querySelectorAll(".pf-base-table thead th")).map((el) => ({
                        col: el.getAttribute("data-pf-col") || el.className,
                        text: (el.textContent || "").trim(),
                        w: Math.round(el.getBoundingClientRect().width),
                    }));
                    const activeFile = window.app.workspace.getActiveFile()?.path || "";
                    return {
                        synced_keys: Object.keys(snap?.rows || {}).sort(),
                        md_files: window.app.vault.getMarkdownFiles().length,
                        pfBaseDom,
                        rowCount,
                        thCols,
                        activeFile,
                    };
                }"""
            )
            if art_dir:
                page.screenshot(path=str(art_dir / "real-obsidian-base.png"))
            th_col_map = {c.get("col"): int(c.get("w") or 0) for c in (obs2.get("thCols") or [])}
            check(
                "OBS-2 Real Zotero sync + real Obsidian Bases Hub renders all 4 synced papers & visible Title/Status columns",
                obs2.get("synced_keys") == ["CJK00001", "CLD00001", "EXST0001", "NEW00973"]
                and obs2.get("pfBaseDom") is True
                and int(obs2.get("rowCount") or 0) >= 4
                and th_col_map.get("title", 0) >= 100
                and th_col_map.get("ocr_status", 0) >= 50,
                f"keys={obs2.get('synced_keys')} md={obs2.get('md_files')} rows={obs2.get('rowCount')} thCols={obs2.get('thCols')} file={obs2.get('activeFile')}",
            )

            # ── OBS-2b: Broken pf-inbox.base Auto-Heal + Zero Base Activity Strip Overlap ──
            healed_inbox_txt = (vault / "Bases" / "pf-inbox.base").read_text(encoding="utf-8")
            obs2b = page.evaluate(
                """async () => {
                    const a = window.app;
                    const pl = a.plugins.getPlugin("paperforge");

                    // 1. Verify active OCR Base status strip sits in normal flow with ZERO overlap against search/view toolbar
                    pl._ocrRunning = true;
                    pl._ocrProgress = { current: 0, total: 1, key: "NEW00973", progressPct: 42 };
                    a.workspace.trigger("paperforge:state-changed", { changedKeys: ["NEW00973"], progressOnly: true });
                    await new Promise((r) => setTimeout(r, 250));

                    const strip = document.querySelector("[data-pf-testid='base-activity-strip']");
                    const stripText = (strip?.textContent || "").trim();
                    const sr = strip ? strip.getBoundingClientRect() : null;
                    const searchEl = document.querySelector(".pf-org-search-input");
                    const segEl = document.querySelector(".pf-org-view-seg");
                    const intersects = (r1, r2) => {
                        if (!r1 || !r2 || r1.width <= 0 || r1.height <= 0 || r2.width <= 0 || r2.height <= 0) return false;
                        return !(r1.right <= r2.left + 1 || r2.right <= r1.left + 1 || r1.bottom <= r2.top + 1 || r2.bottom <= r1.top + 1);
                    };
                    const overlapsSearch = intersects(sr, searchEl ? searchEl.getBoundingClientRect() : null);
                    const overlapsSeg = intersects(sr, segEl ? segEl.getBoundingClientRect() : null);

                    // 2. Verify clearing _ocrRunning hides the strip even if stale _ocrProgress.key remains
                    pl._ocrRunning = false;
                    a.workspace.trigger("paperforge:state-changed", { changedKeys: ["NEW00973"], progressOnly: true });
                    await new Promise((r) => setTimeout(r, 250));
                    const stripAfterIdle = Boolean(document.querySelector("[data-pf-testid='base-activity-strip']"));

                    // 3. Open healed Bases/pf-inbox.base in real Obsidian and confirm zero Bases YAML parse error
                    await a.workspace.openLinkText("Bases/pf-inbox.base", "", false);
                    await new Promise((r) => setTimeout(r, 1000));
                    const inboxErrEl = document.querySelector(".bases-error, .bases-parse-error");
                    const inboxErrText = (inboxErrEl?.textContent || "").trim();
                    const inboxHasBaseDom = Boolean(
                        document.querySelector(".pf-base-root, .pf-base-wrap, .pf-base-table, .bases-view")
                    );

                    // Return to PaperForge Hub for subsequent checks
                    a.commands.executeCommandById("paperforge:paperforge-open-literature-base");
                    await new Promise((r) => setTimeout(r, 500));

                    return {
                        stripVisible: Boolean(strip && sr && sr.height > 0),
                        stripText,
                        overlapsSearch,
                        overlapsSeg,
                        stripAfterIdle,
                        inboxErrText,
                        inboxHasBaseDom,
                    };
                }"""
            )
            check(
                "OBS-2b Broken pf-inbox.base auto-heals & opens cleanly + Base status pill has zero toolbar overlap & clears on idle",
                '  - type: paperforge-table\n    name: "pf-inbox"' in healed_inbox_txt
                and "# paperforge-managed: __pf_managed_inbox_v1__" in healed_inbox_txt
                and obs2b.get("stripVisible") is True
                and "42%" in str(obs2b.get("stripText") or "")
                and obs2b.get("overlapsSearch") is False
                and obs2b.get("overlapsSeg") is False
                and obs2b.get("stripAfterIdle") is False
                and obs2b.get("inboxErrText") == ""
                and obs2b.get("inboxHasBaseDom") is True,
                f"obs2b={obs2b}",
            )

            # ── OBS-3: Real Organizer CRUD inside Live Obsidian -> SQLite + Base Snapshot ──
            obs3 = page.evaluate(
                """async () => {
                    const pl = window.app.plugins.getPlugin("paperforge");
                    const cli = pl.getClient();
                    const c = await cli.orgFolderCreate({ name: "骨科临床研究" });
                    const fid = c?.folder?.id || "";
                    const a = fid ? await cli.orgAssign({ folder_id: fid, add_keys: ["NEW00973"] }) : null;
                    const tree = await cli.orgTree();
                    cli.invalidateCache();
                    const snap = await cli.getBaseTableSnapshot();
                    return {
                        fid,
                        added: a?.added ?? 0,
                        in_tree: Boolean(tree?.folders?.some((f) => f.id === fid && f.name === "骨科临床研究")),
                        projects: snap?.rows?.NEW00973?.projects || [],
                    };
                }"""
            )
            check(
                "OBS-3 Real Organizer folder create + assign persists inside live Obsidian & SQLite",
                bool(obs3.get("fid"))
                and obs3.get("added") == 1
                and obs3.get("in_tree") is True
                and "骨科临床研究" in (obs3.get("projects") or []),
                f"fid={obs3.get('fid')} projects={obs3.get('projects')}",
            )

            # ── OBS-4: Anti-Swallow Cloud OCR + Hermetic PaddleOCR Profile + Local Native OCR ──
            obs4a = page.evaluate(
                """async () => {
                    const cli = window.app.plugins.getPlugin("paperforge").getClient();
                    await cli.configSet("ocr_provider", "paddleocr");
                    const res = await cli.runAction({
                        action_id: "ocr.run",
                        scope: { kind: "papers", keys: ["CLD00001"] },
                        confirm: "ocr.run",
                    });
                    return {
                        ok: res.ok,
                        exitCode: res.exitCode,
                        msg: res.payload?.error?.message || "",
                    };
                }"""
            )
            # Now seed valid named ocr_profile token in keyring and run cloud PaddleOCR!
            keyring_file.write_text(
                json.dumps({"paperforge:ocr:custom_cloud": wire.expected_paddle_token}),
                encoding="utf-8",
            )
            obs4b = page.evaluate(
                """async () => {
                    const cli = window.app.plugins.getPlugin("paperforge").getClient();
                    const cloudOk = await cli.runAction({
                        action_id: "ocr.run",
                        scope: { kind: "papers", keys: ["CLD00001"] },
                        confirm: "ocr.run",
                    });
                    await cli.configSet("ocr_provider", "native_pdf");
                    const nativeOk = await cli.runOcrIndex({
                        kind: "papers",
                        keys: ["NEW00973"],
                    });
                    const recon = await cli.reconstructRender("NEW00973");
                    return {
                        cloud_ok: cloudOk.ok,
                        native_ok: nativeOk.ok,
                        recon_len: recon?.html?.length || 0,
                    };
                }"""
            )
            cld_ft = vault / ".paperforge" / "ocr" / "CLD00001" / "fulltext.md"
            nat_ft = vault / ".paperforge" / "ocr" / "NEW00973" / "fulltext.md"
            check(
                "OBS-4 Real Obsidian Anti-Swallow OCR error + Hermetic Cloud PaddleOCR + Local PDFium OCR + Reconstruct",
                obs4a.get("ok") is False
                and "token" in str(obs4a.get("msg") or "").lower()
                and obs4b.get("cloud_ok") is True
                and cld_ft.is_file()
                and "Hermetic PaddleOCR cloud payload" in cld_ft.read_text(encoding="utf-8")
                and obs4b.get("native_ok") is True
                and nat_ft.is_file()
                and int(obs4b.get("recon_len") or 0) > 50,
                f"err_msg={obs4a.get('msg')!r} cloud={obs4b.get('cloud_ok')} native={obs4b.get('native_ok')} recon={obs4b.get('recon_len')}",
            )

            # ── OBS-5: Real Obsidian Settings Tab + Companion Sidebar + Open PDF Leaf + Screenshot ──
            obs5_settings = page.evaluate(
                """async () => {
                    const a = window.app;
                    for (const b of Array.from(document.querySelectorAll(".modal button, button"))) {
                        const txt = (b.textContent || "").trim().toLowerCase();
                        if (txt.includes("trust author") || txt.includes("信任")) {
                            b.click();
                            await new Promise((r) => setTimeout(r, 300));
                            break;
                        }
                    }
                    a.setting.open();
                    await new Promise((r) => setTimeout(r, 400));
                    a.setting.openTabById("paperforge");
                    await new Promise((r) => setTimeout(r, 900));
                    const activeTab = a.setting.activeTab;
                    const settingsEl =
                        activeTab?.containerEl ||
                        document.querySelector(".pf-settings-shell, .vertical-tab-content");
                    const settingsText = (settingsEl?.textContent || "").trim();
                    return {
                        activeTabId: activeTab?.id || "",
                        settingsTextLen: settingsText.length,
                        hasPaperForgeLabel: settingsText.includes("PaperForge") || settingsText.includes("Zotero") || settingsText.includes("OCR"),
                    };
                }"""
            )
            if art_dir:
                page.screenshot(path=str(art_dir / "real-obsidian-settings.png"))

            obs5 = page.evaluate(
                """async () => {
                    const a = window.app;
                    const pl = a.plugins.getPlugin("paperforge");
                    a.setting.close();
                    await new Promise((r) => setTimeout(r, 300));

                    a.commands.executeCommandById("paperforge:paperforge-status-panel");
                    await new Promise((r) => setTimeout(r, 900));
                    const hasSidebar = Boolean(
                        document.querySelector(".paperforge-status-panel, [data-type='paperforge-status-view']")
                    );

                    await pl.openPaperPdf("NEW00973");
                    await new Promise((r) => setTimeout(r, 1200));
                    const openTypes = a.workspace.getLeavesOfType("paperforge-pdf-view").length
                        + a.workspace.getLeavesOfType("pdf").length;
                    const pdfRenderedPages = document.querySelectorAll(".pf-pdf-page, .pf-pdf-page-slot, canvas").length;
                    return { hasSidebar, openTypes, pdfRenderedPages };
                }"""
            )
            if art_dir:
                page.screenshot(path=str(art_dir / "real-obsidian-reader.png"))

            check(
                "OBS-5 Real Obsidian Settings Tab + Companion Sidebar + PDF Reader Leaf + 0 unhandled pageerrors",
                int(obs5_settings.get("settingsTextLen") or 0) > 50
                and obs5_settings.get("hasPaperForgeLabel") is True
                and obs5.get("hasSidebar") is True
                and int(obs5.get("openTypes") or 0) >= 1
                and len(page_errors) == 0,
                f"tab={obs5_settings.get('activeTabId')} settingsLen={obs5_settings.get('settingsTextLen')} sidebar={obs5.get('hasSidebar')} pdfLeaves={obs5.get('openTypes')} pages={obs5.get('pdfRenderedPages')} pageErrors={page_errors}",
            )

            # ── OBS-6: Real Obsidian Tab 6 (kernel_storage) Vault Health ──
            obs6 = page.evaluate(
                """async () => {
                    const a = window.app;
                    try {
                        a.commands?.executeCommandById?.("app:open-settings");
                    } catch {}
                    a.setting.open();
                    await new Promise((r) => setTimeout(r, 400));
                    a.setting.openTabById("paperforge");
                    await new Promise((r) => setTimeout(r, 700));

                    const waitFor = async (pred, timeoutMs = 15000) => {
                        const deadline = Date.now() + timeoutMs;
                        while (Date.now() < deadline) {
                            if (pred()) return true;
                            await new Promise((r) => setTimeout(r, 150));
                        }
                        return Boolean(pred());
                    };

                    const findInSettings = (sel) =>
                        document.querySelector(sel) ||
                        a.setting?.activeTab?.containerEl?.querySelector?.(sel) ||
                        a.setting?.containerEl?.querySelector?.(sel) ||
                        null;

                    let tab6Btn = findInSettings("[data-pf-tab='kernel_storage'], #pf-v21-tab-kernel_storage");
                    if (!tab6Btn) {
                        const active = a.setting?.activeTab;
                        if (active) {
                            active._setupJourneyDismissedForSession = true;
                            active._setupJourneyExplicitlyOpened = false;
                            if (typeof active.display === "function") active.display();
                            await new Promise((r) => setTimeout(r, 400));
                        }
                        tab6Btn = findInSettings("[data-pf-tab='kernel_storage'], #pf-v21-tab-kernel_storage");
                    }
                    if (!tab6Btn) {
                        const activeEl = a.setting?.activeTab?.containerEl;
                        const textSample = (activeEl?.textContent || "").slice(0, 120);
                        a.setting.close();
                        return { foundTab6: false, textSample };
                    }
                    tab6Btn.click();

                    const panelReady = await waitFor(() =>
                        Boolean(findInSettings("[data-pf-testid='vault-health-panel']")) &&
                        Boolean(findInSettings("[data-pf-testid='vault-health-deep-scan']"))
                    );
                    if (!panelReady) {
                        a.setting.close();
                        return { foundTab6: true, panelReady: false };
                    }

                    const scanBtn = findInSettings("[data-pf-testid='vault-health-deep-scan']");
                    scanBtn.click();

                    // Wait for deep scan to complete (button re-enabled and result or error rendered)
                    const settled = await waitFor(() => {
                        const btn = findInSettings("[data-pf-testid='vault-health-deep-scan']");
                        if (!btn || btn.disabled) return false;
                        return Boolean(
                            findInSettings(".pf-vh-clean") ||
                            findInSettings(".pf-vh-summary") ||
                            findInSettings("[data-pf-testid^='vault-health-card-']") ||
                            findInSettings("[data-pf-testid='vault-health-error']")
                        );
                    }, 20000);

                    const errEl = findInSettings("[data-pf-testid='vault-health-error']");
                    const hasErr = Boolean(errEl);
                    const errText = (errEl?.textContent || "").trim();
                    const panelScope =
                        document.querySelector("[data-pf-testid='vault-health-panel']") ||
                        a.setting?.activeTab?.containerEl ||
                        document;
                    const cardCount = panelScope.querySelectorAll("[data-pf-testid^='vault-health-card-']").length;
                    const isClean = Boolean(findInSettings(".pf-vh-clean"));
                    const hasSummary = Boolean(findInSettings(".pf-vh-summary"));

                    let archivedAttempted = false;
                    let archivedDone = false;
                    const firstArchiveBtn = findInSettings("[data-pf-testid^='vault-health-archive-']");
                    if (firstArchiveBtn) {
                        archivedAttempted = true;
                        firstArchiveBtn.click();
                        const confirmReady = await waitFor(() =>
                            Boolean(findInSettings("[data-pf-testid^='vault-health-confirm-ok-']"))
                        , 5000);
                        if (confirmReady) {
                            const okBtn = findInSettings("[data-pf-testid^='vault-health-confirm-ok-']");
                            okBtn.click();
                            archivedDone = await waitFor(() => {
                                const b = findInSettings("[data-pf-testid='vault-health-deep-scan']");
                                return Boolean(b && !b.disabled);
                            }, 15000);
                        }
                    }

                    const panelStillMounted = Boolean(findInSettings("[data-pf-testid='vault-health-panel']"));
                    const panelInDocument = Boolean(document.querySelector("[data-pf-testid='vault-health-panel']"));
                    const diagSample = (panelScope?.textContent || "").trim().slice(0, 140);
                    return {
                        foundTab6: true,
                        panelReady,
                        settled,
                        hasErr,
                        errText,
                        cardCount,
                        isClean,
                        hasSummary,
                        archivedAttempted,
                        archivedDone,
                        panelStillMounted,
                        panelInDocument,
                        diagSample,
                    };
                }"""
            )
            if art_dir:
                page.screenshot(path=str(art_dir / "real-obsidian-tab6.png"))
            page.evaluate("() => { try { window.app.setting.close(); } catch {} }")
            page.wait_for_timeout(250)
            check(
                "OBS-6 Real Obsidian Tab 6 Vault Health renders cleanly, runs full check, handles safe findings/healthy state + 0 pageerrors",
                obs6.get("foundTab6") is True
                and obs6.get("panelReady") is True
                and obs6.get("settled") is True
                and obs6.get("hasErr") is False
                and obs6.get("panelStillMounted") is True
                and (obs6.get("archivedAttempted") is False or obs6.get("archivedDone") is True)
                and len(page_errors) == 0,
                f"obs6={obs6} pageErrors={page_errors}",
            )

            # ── OBS-7: Real Obsidian Search + Annotation Persistence ──
            obs7 = page.evaluate(
                """async () => {
                    const cli = window.app.plugins.getPlugin("paperforge").getClient();
                    const searchHits = await cli.search("Biofilm");
                    const created = await cli.addAnnotation("NEW00973", {
                        page: 1,
                        rects: [[0.1, 0.2, 0.7, 0.28]],
                        kind: "highlight",
                        color: "yellow",
                        intent: "evidence",
                        exact_text: "Real Obsidian OBS-7 annotation payload",
                        comment: "OBS-7 persisted comment",
                    });
                    const listed = await cli.listAnnotations("NEW00973");
                    const found = Array.isArray(listed)
                        ? listed.find((a) => a && a.ann_id === created?.ann_id)
                        : null;
                    return {
                        searchHitCount: Array.isArray(searchHits) ? searchHits.length : 0,
                        createdId: created?.ann_id || "",
                        listedCount: Array.isArray(listed) ? listed.length : 0,
                        persistedComment: found?.comment || "",
                        persistedMatch: Boolean(
                            created?.ann_id &&
                            found &&
                            found.comment === "OBS-7 persisted comment"
                        ),
                    };
                }"""
            )
            check(
                "OBS-7 Real Obsidian Search + Annotation Persistence (NEW00973) + 0 pageerrors",
                int(obs7.get("searchHitCount") or 0) >= 1
                and bool(obs7.get("createdId"))
                and obs7.get("persistedMatch") is True
                and len(page_errors) == 0,
                f"obs7={obs7} pageErrors={page_errors}",
            )

            browser.close()

    finally:
        if obs_proc is not None:
            try:
                obs_proc.terminate()
                obs_proc.wait(timeout=8)
            except Exception:
                try:
                    obs_proc.kill()
                except Exception:
                    pass
        if art_dir and obs_log_path.is_file():
            shutil.copy2(obs_log_path, art_dir / "obsidian_stdout_stderr.log")
        wire.close()
        rm_tree_safe(work_root)

    if failures:
        print(f"\nREAL OBSIDIAN ELECTRON E2E FAILED ({len(failures)} failures)", file=sys.stderr)
        return 1
    print("\n" + "=" * 64)
    print("L5 REAL OFFICIAL OBSIDIAN ELECTRON + CDP E2E PASSED 100%!")
    return 0


if __name__ == "__main__":
    sys.exit(main())
