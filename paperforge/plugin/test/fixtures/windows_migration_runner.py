#!/usr/bin/env python3
"""Reusable real-Obsidian Windows heavy-cutover migration runner (standalone).

Drives the *actual* Settings CTA in a real Obsidian process (CDP via
Playwright, shell-free launch), confirms in the real Upgrade Modal, then
verifies the same-vault reopen end state on disk: heavy flag cleared, legacy
ocr/trash moved with hashes intact, personal note untouched, no extra
cutover backup, heal finished and the first real SQLite sync committed
(post_upgrade_sync_pending cleared + usable index DB with rows).

The finishing flow may close the window and relaunch Obsidian through the
native daemon's on-parent-exit finalizer; that relaunched instance has no
CDP port, so post-reopen verification falls back to (a) matching the
relaunched Obsidian process by vault path in its command line and
(b) re-probing state from disk / an explicit refreshUpgradePlan() when CDP
survives. No in-app fake state is injected: the only seeds are genuine
on-disk fixture files (vault layout, plugin settings, runtime pointer,
Zotero fixture DB).

Usage (CI):
  python windows_migration_runner.py \
    --obsidian D:/programs/Obsidian/Obsidian.exe \
    --asar %APPDATA%/obsidian/obsidian-1.15.1.asar \
    --artifacts DIR_WITH_main.js_styles.css_manifest.json \
    --daemon PATH_TO_paperforge-daemon.exe \
    --python PATH_TO_CANDIDATE_INTERPRETER \
    --out OUTPUT_DIR [--heavy-entries N] [--keep]

--asar is optional (the installed exe's bundled app is used when omitted;
when given it is copied into the isolated user-data dir, exactly how real
Obsidian picks up a downloaded asar). --artifacts defaults to the in-repo
plugin dir. --daemon falls back to a managed
~/.paperforge/bin/paperforge-daemon.exe when present. Exit 0 iff all hard
checks pass. Test processes and the sandbox vault are always cleaned up
unless --keep is given (and --keep is defaulted on failure evidence copy:
evidence/screenshots always land in --out first).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from pathlib import Path

PLUGIN_DIR = Path(__file__).resolve().parents[2]
FIXTURES_DIR = Path(__file__).resolve().parent
REPO_ROOT = Path(__file__).resolve().parents[4]
DEFAULT_OBSIDIAN = Path(r"D:\programs\Obsidian\Obsidian.exe")
ARTIFACT_NAMES = ("main.js", "styles.css", "manifest.json")


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def read_json(p: Path):
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return None


def wait_until(pred, timeout_s: float, interval: float = 1.0):
    """Bounded poll; returns pred()'s truthy value or None on timeout."""
    deadline = time.monotonic() + timeout_s
    while True:
        val = pred()
        if val:
            return val
        if time.monotonic() >= deadline:
            return None
        time.sleep(interval)


# ── fixture building ───────────────────────────────────────────────────────

def build_zotero_fixture(zdir: Path, python_exe: Path) -> None:
    """Build the Zotero fixture with the candidate interpreter.

    The host Python only drives Playwright; project imports belong to the
    candidate runtime under test.
    """
    script = (
        "import importlib.util,sys;"
        "spec=importlib.util.spec_from_file_location("
        "'build_settings_e2e_fixtures', sys.argv[1]);"
        "mod=importlib.util.module_from_spec(spec); spec.loader.exec_module(mod);"
        "from pathlib import Path;"
        "mod._build_zotero_fixture(Path(sys.argv[2]))"
    )
    subprocess.run(
        [str(python_exe), "-I", "-c", script,
         str(FIXTURES_DIR / "build_settings_e2e_fixtures.py"), str(zdir)],
        check=True, timeout=120,
    )


def seed_config(vault: Path, python_exe: Path, zdir: Path) -> str:
    """Seed canonical paperforge.json via the installed candidate interpreter."""
    script = (
        "import sys;"
        "from pathlib import Path;"
        "from paperforge.config import bootstrap_config, set_config;"
        "v = Path(sys.argv[1]); bootstrap_config(v);"
        "set_config(v, 'system_dir', '.paperforge');"
        "set_config(v, 'resources_dir', 'Resources');"
        "set_config(v, 'literature_dir', 'Literature');"
        "set_config(v, 'base_dir', 'Bases');"
        "set_config(v, 'zotero_data_dir', sys.argv[2]);"
        "set_config(v, 'zotero_source_mode', 'sqlite');"
        "set_config(v, 'zotero_selected_collections', '[\"*\"]')"
    )
    subprocess.run(
        [str(python_exe), "-I", "-c", script, str(vault), str(zdir)],
        check=True, timeout=60, env=dict(os.environ, PYTHONUTF8="1"),
    )
    return "candidate-config-seam"


def build_fixture(work: Path, artifacts: Path, python_exe: Path, heavy_entries: int,
                  engine_version: str) -> dict:
    """Build the post-basic-cutover / heavy-pending synthetic vault + Zotero dir."""
    vault = work / "vault"
    zdir = work / "zotero"
    backup_dir = vault / ".paperforge" / "backups" / "upgrade-20260101T000000Z"
    legacy = vault / "System" / "PaperForge"
    (vault / "Resources" / "Literature").mkdir(parents=True, exist_ok=True)
    (vault / "Personal").mkdir(parents=True, exist_ok=True)
    (legacy / "trash").mkdir(parents=True, exist_ok=True)
    (vault / ".paperforge" / "indexes").mkdir(parents=True, exist_ok=True)
    backup_dir.mkdir(parents=True, exist_ok=True)

    personal_note = vault / "Personal" / "MyNotes.md"
    personal_note.write_text("# Personal Lab Notebook\n\nUntouched user content.\n", encoding="utf-8")
    (legacy / "user-keep.md").write_text("user file in legacy tree\n", encoding="utf-8")
    (legacy / "trash" / "old.txt").write_text("trash sample\n", encoding="utf-8")
    (backup_dir / "cutover-meta.json").write_text(
        json.dumps({"previous_system_dir": "System"}, indent=2), encoding="utf-8")
    (vault / ".paperforge" / "indexes" / "formal-library.json").write_text(
        json.dumps({"version": 1, "items": []}, indent=2), encoding="utf-8")

    ocr_hashes: dict[str, str] = {}
    for i in range(1, heavy_entries + 1):
        key = "ZOTKEY01" if i == 1 else f"MIG{i:04d}"
        res = legacy / "ocr" / key / "json" / "result.json"
        res.parent.mkdir(parents=True, exist_ok=True)
        if i == 1:
            p0_body = (
                "Preserved migration fixture text. "
                + "Cartilage hydrogel scaffolds promote osteochondral regeneration in preclinical models. " * 4
            )
            p1_body = (
                "Methods and quantitative biomechanical outcomes confirmed sustained extracellular matrix "
                "deposition across all treated cartilage repair groups. " * 4
            )
            result = {
                "pages": [
                    {
                        "page_index": 0,
                        "prunedResult": {
                            "parsing_res_list": [
                                {
                                    "block_label": "paragraph_title",
                                    "block_bbox": [10, 40, 400, 80],
                                    "block_order": 1,
                                    "block_content": "Introduction",
                                },
                                {
                                    "block_label": "text",
                                    "block_bbox": [10, 100, 500, 320],
                                    "block_order": 2,
                                    "block_content": p0_body,
                                },
                            ]
                        },
                    },
                    {
                        "page_index": 1,
                        "prunedResult": {
                            "parsing_res_list": [
                                {
                                    "block_label": "paragraph_title",
                                    "block_bbox": [10, 40, 400, 80],
                                    "block_order": 1,
                                    "block_content": "Results",
                                },
                                {
                                    "block_label": "text",
                                    "block_bbox": [10, 100, 500, 320],
                                    "block_order": 2,
                                    "block_content": p1_body,
                                },
                            ]
                        },
                    },
                ]
            }
            res.write_text(json.dumps(result) + "\n", encoding="utf-8")
            (res.parent.parent / "fulltext.md").write_text(
                f"<!-- page 1 -->\n\n## Introduction\n\n{p0_body}\n\n<!-- page 2 -->\n\n## Results\n\n{p1_body}\n",
                encoding="utf-8",
            )
        else:
            result = {"pages": [{"page_index": 0, "prunedResult": {"parsing_res_list": []}},
                                {"page_index": 1, "prunedResult": {"parsing_res_list": [{
                "block_label": "text", "block_bbox": [10, 180, 200, 220], "block_order": 1,
                "block_content": "Preserved migration fixture text.",
            }]}}]}
            res.write_text(json.dumps(result) + "\n", encoding="utf-8")
        if i == 1 or i == heavy_entries:
            ocr_hashes[key] = sha256_file(res)

    manifest = {
        "schema_version": 1,
        "layout_version": 2,
        "paperforge_version": engine_version,
        "engine_ssot": "sqlite",
        "default_system_dir": ".paperforge",
        "heal_pending": True,
        "post_upgrade_sync_pending": True,
        "heavy_cutover_pending": True,
        "migration_history": [{
            "timestamp": "20260101T000000Z",
            "mode": "fast_cutover",
            "status": "partial_success",
            "backup_dir": str(backup_dir),
            "steps": ["config_commit"],
            "error_count": 0,
        }],
    }
    (vault / ".paperforge" / "vault-manifest.json").write_text(
        json.dumps(manifest, indent=2), encoding="utf-8")

    build_zotero_fixture(zdir, python_exe)
    config_mode = seed_config(vault, python_exe, zdir)

    # Obsidian vault config + plugin slot (candidate artifacts, exact files).
    ob = vault / ".obsidian"
    plug = ob / "plugins" / "paperforge"
    plug.mkdir(parents=True, exist_ok=True)
    (ob / "app.json").write_text(
        json.dumps({"restrictedMode": False, "language": "en"}, indent=2), encoding="utf-8")
    (ob / "appearance.json").write_text("{}", encoding="utf-8")
    (ob / "community-plugins.json").write_text(json.dumps(["paperforge"], indent=2), encoding="utf-8")
    (ob / "core-plugins.json").write_text(json.dumps([
        "file-explorer", "global-search", "switcher", "backlink", "canvas",
        "outgoing-link", "tag-pane", "properties", "page-preview", "templates",
        "note-composer", "command-palette", "editor-status", "bookmarks",
        "outline", "word-count", "file-recovery",
    ], indent=2), encoding="utf-8")
    for name in ARTIFACT_NAMES:
        shutil.copy2(artifacts / name, plug / name)
    (plug / "data.json").write_text(json.dumps({
        "language": "en",
        "_setup_complete": True,
        "autoSyncEnabled": True,
        "zotero_data_dir": str(zdir),
        "zotero_selected_collections": ["*"],
    }, indent=2), encoding="utf-8")

    backups_root = vault / ".paperforge" / "backups"
    return {
        "vault": vault,
        "zdir": zdir,
        "legacy": legacy,
        "config_mode": config_mode,
        "personal_note_hash": sha256_file(personal_note),
        "ocr_hashes": ocr_hashes,
        "ocr_entries": heavy_entries,
        "backups_before": sorted(p.name for p in backups_root.glob("upgrade-*") if p.is_dir()),
    }


def query_engine_version(python_exe: Path, artifacts_manifest: Path) -> str:
    try:
        r = subprocess.run(
            [str(python_exe), "-c",
             "import paperforge; print(paperforge.__version__)"],
            capture_output=True, text=True, timeout=30, shell=False,
            env=dict(os.environ, PYTHONUTF8="1"),
        )
        ver = r.stdout.strip().splitlines()[-1].strip() if r.returncode == 0 and r.stdout.strip() else ""
        if ver:
            return ver
    except Exception:
        pass
    doc = read_json(artifacts_manifest) or {}
    return str(doc.get("version") or "2.0.30")


def seed_runtime(home: Path, python_exe: Path, daemon_src: Path | None,
                 engine_version: str) -> Path | None:
    """Write the genuine runtime pointer + managed daemon into isolated HOME."""
    runtime_dir = home / ".paperforge" / "runtime"
    runtime_dir.mkdir(parents=True, exist_ok=True)
    env_root = python_exe.parent.parent  # venv root for .../Scripts/python.exe
    pointer = {
        "schema_version": 1,
        "python_path": str(python_exe),
        "environment_root": str(env_root),
        "paperforge_version": engine_version,
    }
    (runtime_dir / "pointer.json").write_text(json.dumps(pointer, indent=2), encoding="utf-8")
    daemon_dst = None
    if daemon_src:
        bin_dir = home / ".paperforge" / "bin"
        bin_dir.mkdir(parents=True, exist_ok=True)
        daemon_dst = bin_dir / "paperforge-daemon.exe"
        shutil.copy2(daemon_src, daemon_dst)
        # Seed daemon meta so the plugin's ensure step takes its
        # zero-network fast path (tag+sha+fresh checkedAt) instead of
        # downloading the published release daemon over the candidate.
        sha = sha256_file(daemon_dst)
        meta = {
            "tag": engine_version,
            "sha256": sha,
            "binaryPath": str(daemon_dst),
            "checkedAt": int(time.time() * 1000),
        }
        (bin_dir / ".daemon-meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
        (bin_dir / ".daemon-version").write_text(engine_version, encoding="utf-8")
    return daemon_dst


# ── process helpers ────────────────────────────────────────────────────────

def obsidian_pids() -> dict[int, list[str]]:
    try:
        import psutil
    except Exception:
        return {}
    out = {}
    for p in psutil.process_iter(["name", "cmdline"]):
        try:
            if "obsidian" in (p.info.get("name") or "").lower():
                out[p.pid] = p.info.get("cmdline") or []
        except Exception:
            continue
    return out


def kill_tree(pid: int, baseline: set[int]) -> None:
    """Terminate pid's tree (never a baseline/production pid), bounded."""
    if pid in baseline or pid == os.getpid():
        return
    try:
        import psutil
        root = psutil.Process(pid)
        procs = [root, *root.children(recursive=True)]
    except Exception:
        procs = []
    if procs:
        for p in procs:
            if p.pid not in baseline:
                try:
                    p.terminate()
                except Exception:
                    pass
        _, alive = psutil.wait_procs(procs, timeout=8)
        for p in alive:
            try:
                p.kill()
            except Exception:
                pass
    else:
        subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"],
                       capture_output=True, timeout=20, shell=False)


def find_relaunched(baseline: set[int], launched_pid: int, vault_marker: str) -> int | None:
    """New Obsidian pid whose cmdline references our vault (the URI relaunch)."""
    for pid, cmd in obsidian_pids().items():
        if pid in baseline or pid == launched_pid:
            continue
        joined = " ".join(cmd)
        if vault_marker in joined and "obsidian://open" in joined:
            return pid
    return None


# ── CDP driving ────────────────────────────────────────────────────────────

def set_theme(page, dark: bool) -> None:
    target = "obsidian" if dark else "moonstone"
    try:
        page.evaluate(
            """(theme) => {
                if (window.app && typeof window.app.changeTheme === 'function') {
                    window.app.changeTheme(theme);
                } else {
                    document.body.classList.toggle('theme-dark', theme === 'obsidian');
                    document.body.classList.toggle('theme-light', theme === 'moonstone');
                }
            }""", target)
    except Exception:
        pass
    time.sleep(0.35)


def dismiss_trust(page) -> None:
    for _ in range(10):
        if page.locator(".pf-status-bar-item").count() > 0:
            return
        clicked = False
        for sel in ("button:has-text('Trust author')", "button:has-text('信任作者')",
                    "button:has-text('信任仓库作者并启用插件')",
                    "button:has-text('Turn on community plugins')",
                    "button:has-text('开启第三方插件')", "button:has-text('启用插件')"):
            loc = page.locator(sel)
            if loc.count() != 0 and loc.first.is_visible():
                try:
                    loc.first.click(timeout=3000)
                except Exception:
                    try:
                        loc.first.evaluate("e => e.click()", timeout=3000)
                    except Exception:
                        pass
                clicked = True
                break
        if not clicked:
            time.sleep(0.5)


def open_settings(page, shot_dir=None) -> None:
    def settings_open() -> bool:
        try:
            return bool(page.evaluate("""() => {
                const s = window.app && window.app.setting;
                if (s && s.isOpen) return true;
                if (document.querySelector('.pf-settings-shell')) return true;
                if (document.querySelector('.modal.mod-settings')) return true;
                return !!document.querySelector('.vertical-tab-nav-item');
            }"""))
        except Exception:
            return False

    def try_click(loc) -> None:
        try:
            if loc.count() != 0 and loc.first.is_visible():
                loc.first.click(timeout=4000)
                return
        except Exception:
            pass
        try:
            if loc.count() != 0:
                loc.first.evaluate("e => e.click()", timeout=3000)
        except Exception:
            pass

    def snap(name: str) -> None:
        if shot_dir is not None:
            try:
                page.screenshot(path=str(Path(shot_dir) / name))
            except Exception:
                pass

    gear = page.locator("[aria-label='设置'], [aria-label='Settings']")
    try_click(gear)
    opened = wait_until(settings_open, 8.0, interval=0.5)
    snap("settings-step1-gear.png")
    if not opened:
        page.evaluate("""() => { const c = window.app?.commands;
            if (c && c.executeCommandById) c.executeCommandById('app:open-settings'); }""")
        opened = wait_until(settings_open, 8.0, interval=0.5)
        snap("settings-step2-command.png")
    if not opened:
        page.evaluate("""() => { const s = window.app?.setting;
            if (s && s.open) s.open(); }""")
        opened = wait_until(settings_open, 8.0, interval=0.5)
        snap("settings-step3-api.png")
    if not opened:
        page.keyboard.press("Control+,")
        opened = wait_until(settings_open, 8.0, interval=0.5)
        snap("settings-step4-hotkey.png")
    if not opened:
        diag = page.evaluate("""() => {
            const s = window.app && window.app.setting;
            return {isOpen: !!(s && s.isOpen),
                modalCls: (s && s.modalEl && s.modalEl.className) || '',
                shell: !!document.querySelector('.pf-settings-shell'),
                nav: document.querySelectorAll('.vertical-tab-nav-item').length,
                body: document.body.innerText.slice(0, 300)};
        }""")
        raise RuntimeError(f"settings never opened; diag={diag}")
    def find_shell_page():
        try:
            pages = [pg for ctx in page.context.browser.contexts for pg in ctx.pages]
        except Exception:
            pages = [page]
        for pg in pages:
            try:
                if pg.locator(".pf-settings-shell").count() != 0:
                    return pg
            except Exception:
                continue
        return None

    shell_page = find_shell_page()
    if shell_page is None:
        page.evaluate("""() => { const s = window.app?.setting;
            if (s && s.openTabById) s.openTabById('paperforge'); }""")
        snap("settings-step5-tab.png")
        shell_page = wait_until(find_shell_page, 30.0, interval=0.5)
    if shell_page is None:
        diag = page.evaluate("""() => {
            const s = window.app && window.app.setting;
            return {isOpen: !!(s && s.isOpen),
                modalCls: (s && s.modalEl && s.modalEl.className) || '',
                popout: !!(s && s.popout)};
        }""")
        snap("settings-step6-shell-timeout.png")
        raise RuntimeError(f"settings shell never appeared; diag={diag}")
    return shell_page


def cdp_ready(port: int, timeout_s: float = 60.0) -> str | None:
    import urllib.request
    url = f"http://127.0.0.1:{port}/json/version"

    def probe():
        try:
            with urllib.request.urlopen(url, timeout=3) as r:
                return json.loads(r.read().decode("utf-8")).get("webSocketDebuggerUrl")
        except Exception:
            return None

    return wait_until(probe, timeout_s, interval=0.5)


def db_row_counts(vault: Path) -> dict:
    db = vault / ".paperforge" / "indexes" / "paperforge.db"
    if not db.is_file():
        return {"exists": False}
    counts: dict[str, int] = {}
    try:
        conn = sqlite3.connect(f"file:{db.as_posix()}?mode=ro", uri=True, timeout=10)
        tables = [r[0] for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
        for t in tables:
            try:
                counts[t] = int(conn.execute(f'SELECT COUNT(*) FROM "{t}"').fetchone()[0])
            except Exception:
                counts[t] = -1
        conn.close()
    except Exception as exc:
        return {"exists": True, "error": str(exc)}
    return {"exists": True, "size": db.stat().st_size, "tables": counts,
            "total_rows": sum(v for v in counts.values() if v > 0)}


# ── main ───────────────────────────────────────────────────────────────────

def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--obsidian", type=Path, default=DEFAULT_OBSIDIAN)
    ap.add_argument("--asar", type=Path, default=None,
                    help="optional app.asar copied into the isolated user-data dir")
    ap.add_argument("--artifacts", type=Path, default=PLUGIN_DIR,
                    help="dir containing exact main.js, styles.css, manifest.json")
    ap.add_argument("--daemon", type=Path, default=None,
                    help="path to paperforge-daemon(.exe) candidate binary")
    ap.add_argument("--python", type=Path, default=Path(sys.executable),
                    help="installed candidate interpreter")
    ap.add_argument("--engine-version", default=None,
                    help="override seeded pointer version (default: queried)")
    ap.add_argument("--out", type=Path, default=None)
    ap.add_argument("--heavy-entries", type=int, default=3,
                    help="synthetic legacy ocr/ entries (971 = representative)")
    ap.add_argument("--timeout-seconds", type=float, default=600.0,
                    help="overall post-click deadline for reopen+heal+sync")
    ap.add_argument("--keep", action="store_true", help="keep sandbox on success too")
    args = ap.parse_args()
    for _attr in ("obsidian", "artifacts", "daemon", "python", "out"):
        _val = getattr(args, _attr, None)
        if _val is not None:
            setattr(args, _attr, Path(str(_val).strip()))
    if args.asar is not None:
        args.asar = Path(str(args.asar).strip())

    # Python 3.11 preserves a relative mkdtemp(dir=...). Obsidian and its
    # vault-scoped workers must resolve USERPROFILE to the same runtime pointer.
    out = (args.out or Path(tempfile.mkdtemp(prefix="pf-win-migration-"))).resolve()
    out.mkdir(parents=True, exist_ok=True)
    evidence: dict = {
        "checks": [], "started_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "obsidian": str(args.obsidian), "asar": str(args.asar) if args.asar else None,
        "artifacts": str(args.artifacts), "daemon": str(args.daemon) if args.daemon else None,
        "python": str(args.python), "heavy_entries": args.heavy_entries,
        "screenshots": [], "timings_ms": {}, "notes": [],
    }

    def check(name: str, ok: bool, detail: str = "") -> None:
        evidence["checks"].append({"name": name, "ok": bool(ok), "detail": detail[:500]})
        print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f" — {detail[:160]}" if detail else ""), flush=True)

    # ── validate inputs (fail fast, before launching anything) ──
    ok = True
    for name in ARTIFACT_NAMES:
        if not (args.artifacts / name).is_file():
            check(f"artifact:{name}", False, f"missing in {args.artifacts}")
            ok = False
    check("obsidian-exe", args.obsidian.is_file(), str(args.obsidian))
    ok = ok and args.obsidian.is_file()
    if args.asar is not None:
        check("asar", args.asar.is_file(), str(args.asar))
        ok = ok and args.asar.is_file()
    daemon_src = args.daemon
    if daemon_src is None:
        for cand in (os.environ.get("PAPERFORGE_NATIVE_DAEMON_PATH"),
                     str(Path.home() / ".paperforge" / "bin" / "paperforge-daemon.exe")):
            if cand and Path(cand).is_file():
                daemon_src = Path(cand)
                break
    check("daemon-binary", daemon_src is not None and daemon_src.is_file(),
          str(daemon_src) if daemon_src else "pass --daemon or install managed daemon")
    ok = ok and daemon_src is not None and daemon_src.is_file()
    check("candidate-python", args.python.is_file(), str(args.python))
    ok = ok and args.python.is_file()
    if not ok:
        (out / "runner-evidence.json").write_text(json.dumps(evidence, indent=2), encoding="utf-8")
        print(f"evidence: {out / 'runner-evidence.json'}")
        return 2

    try:
        from playwright.sync_api import sync_playwright
    except Exception as exc:
        check("playwright-import", False, str(exc))
        (out / "runner-evidence.json").write_text(json.dumps(evidence, indent=2), encoding="utf-8")
        return 2

    evidence["artifact_sha256"] = {
        n: sha256_file(args.artifacts / n)[:16] for n in ARTIFACT_NAMES}
    engine_version = args.engine_version or query_engine_version(
        args.python, args.artifacts / "manifest.json")
    evidence["engine_version"] = engine_version

    work = Path(tempfile.mkdtemp(prefix="pfwinmig-", dir=str(out)))
    home = work / "home"
    appdata = work / "appdata"
    user_data = appdata / "obsidian"
    user_data.mkdir(parents=True, exist_ok=True)
    home.mkdir(parents=True, exist_ok=True)
    proc = None
    relaunched_pid: int | None = None
    baseline_pids: set[int] = set(obsidian_pids())
    evidence["baseline_obsidian_pids"] = sorted(baseline_pids)
    cdp_alive_after = False
    t_apply = t_heavy_cleared = None

    try:
        fx = build_fixture(work, args.artifacts, args.python, args.heavy_entries, engine_version)
        vault: Path = fx["vault"]
        evidence["vault"] = str(vault)
        evidence["config_mode"] = fx["config_mode"]
        check("fixture-built", True,
              f"heavy_entries={fx['ocr_entries']} backups_before={fx['backups_before']}")

        daemon_dst = seed_runtime(home, args.python.resolve() if args.python.is_absolute()
                                  else (Path.cwd() / args.python).resolve(),
                                  daemon_src, engine_version)
        # refresh fixture python_path to the resolved interpreter actually seeded
        user_data_obsidian_json = {
            "vaults": {"pfwinmig00000001": {"path": str(vault),
                                            "ts": int(time.time() * 1000), "open": True}},
            "openSchemes": {"zotero": True}, "cli": False,
        }
        (user_data / "obsidian.json").write_text(
            json.dumps(user_data_obsidian_json), encoding="utf-8")
        if args.asar:
            shutil.copy2(args.asar, user_data / args.asar.name)

        port = free_port()
        env = dict(os.environ)
        env.update({
            "APPDATA": str(appdata),
            "LOCALAPPDATA": str(work / "localappdata"),
            "USERPROFILE": str(home),
            "HOME": str(home),
            "PAPERFORGE_HOME": str(home / ".paperforge"),
            "PYTHONUTF8": "1",
            "PYTHONIOENCODING": "utf-8",
        })
        if daemon_dst:
            env["PAPERFORGE_NATIVE_DAEMON_PATH"] = str(daemon_dst)
        (work / "localappdata").mkdir(parents=True, exist_ok=True)
        cmd = [str(args.obsidian), f"--user-data-dir={user_data}",
               f"--remote-debugging-port={port}", "--force-device-scale-factor=2", "--no-first-run"]
        evidence["launch_cmd"] = cmd
        proc = subprocess.Popen(cmd, env=env, shell=False,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        evidence["launched_pid"] = proc.pid
        ws_url = cdp_ready(port, timeout_s=60.0)
        check("cdp-ready", ws_url is not None, f"port={port} pid={proc.pid}")
        if not ws_url:
            raise RuntimeError("CDP endpoint never became ready")

        with sync_playwright() as pw:
            browser = pw.chromium.connect_over_cdp(ws_url)
            page = None
            for _ in range(40):
                for ctx in browser.contexts:
                    for pg in ctx.pages:
                        if "index.html" in pg.url or "obsidian" in pg.url:
                            page = pg
                            break
                    if page:
                        break
                if page:
                    break
                time.sleep(0.5)
            if page is None:
                raise RuntimeError("no Obsidian page over CDP")
            page.set_viewport_size({"width": 1440, "height": 900})
            page.set_default_timeout(10000)
            def _plugin_ready() -> bool:
                dismiss_trust(page)
                return page.locator(".pf-status-bar-item").count() != 0

            if not wait_until(_plugin_ready, 120.0, interval=1.0):
                shot = out / "startup-timeout.png"
                try:
                    page.screenshot(path=str(shot))
                    evidence["screenshots"].append(shot.name)
                except Exception:
                    pass
                raise RuntimeError("plugin status bar never appeared within 120s")
            time.sleep(1.0)
            for _ in range(4):  # clear any update/welcome modal via Escape
                if page.locator(".modal-bg").count() == 0:
                    break
                page.keyboard.press("Escape")
                time.sleep(0.3)

            main_page = page
            try:
                page = open_settings(main_page, shot_dir=out)
            except Exception:
                shot = out / "settings-open-failed.png"
                try:
                    page.screenshot(path=str(shot))
                    evidence["screenshots"].append(shot.name)
                except Exception:
                    pass
                evidence["page_urls"] = [pg.url for ctx in browser.contexts for pg in ctx.pages]
                raise
            hero_sel = '[data-pf-decision="legacy_vault_upgrade"]'
            try:
                page.wait_for_selector(hero_sel, timeout=120000)
            except Exception:
                try:
                    # Settings can be a popout; only the vault window owns the plugin.
                    diag = main_page.evaluate("""() => {
                        const tab = window.app?.plugins?.plugins?.paperforge?._settingTab;
                        return {
                            installation: tab?._capabilityState?.installation?.reason ?? null,
                            probing: tab?._probing ? [...tab._probing] : null,
                            silentRevalidating: tab?._silentRevalidating ?? null,
                            autoProbed: tab?._overviewAutoProbedThisSession ?? null,
                            autoProbeAttempts: tab?._overviewAutoProbeAttempts ?? null,
                            refreshGeneration: tab?._refreshGeneration ?? null,
                        };
                    }""")
                    evidence["cta_timeout_diag"] = diag
                    diag.update(page.evaluate("""() => {
                        const card = document.querySelector('[data-pf-decision]');
                        return {
                            decision: card?.getAttribute('data-pf-decision') ?? null,
                            cardText: card?.innerText?.slice(0, 600) ?? null,
                        };
                    }"""))
                except Exception as diag_exc:
                    evidence["cta_timeout_diag"] = {"error": str(diag_exc)}
                shot = out / "settings-cta-timeout.png"
                try:
                    page.screenshot(path=str(shot))
                    evidence["screenshots"].append(shot.name)
                except Exception:
                    pass
                raise
            hero_text = page.locator(hero_sel).first.inner_text()[:200].replace("\n", " ")
            check("settings-cta-visible", True, hero_text)
            shot = out / "settings-before-light.png"
            page.locator(".modal.mod-settings .vertical-tab-content").first.screenshot(path=str(shot))
            evidence["screenshots"].append(shot.name)
            set_theme(page, True)
            shot = out / "settings-before-dark.png"
            page.locator(".modal.mod-settings .vertical-tab-content").first.screenshot(path=str(shot))
            evidence["screenshots"].append(shot.name)
            set_theme(page, False)

            primary = page.locator(
                f'{hero_sel} .pf-cc-summary-actions button.pf-action-btn').first
            t_open = time.monotonic()
            primary.click()
            page.wait_for_selector('[data-pf-testid="upgrade-apply-btn"]', timeout=60000)
            evidence["timings_ms"]["cta_to_confirmation"] = round((time.monotonic() - t_open) * 1000)
            modal = page.locator(".modal").filter(
                has=page.locator('[data-pf-testid="upgrade-apply-btn"]')).first
            for dark, theme in ((False, "light"), (True, "dark")):
                set_theme(page, dark)
                shot = out / f"confirmation-{theme}.png"
                modal.screenshot(path=str(shot), scale="device")
                evidence["screenshots"].append(shot.name)
            set_theme(page, False)
            check("upgrade-modal-opened", True, "real CTA click")
            t_apply = time.monotonic()
            page.locator('[data-pf-testid="upgrade-apply-btn"]').first.click()
            check("confirm-clicked", True, "upgrade-apply-btn")

            # ── bounded post-click poll: heavy move → reopen → heal → sync ──
            deadline = time.monotonic() + args.timeout_seconds
            manifest_path = vault / ".paperforge" / "vault-manifest.json"
            reprobed = False
            max_iters = max(1, int(args.timeout_seconds / 2))
            for poll_i in range(max_iters):
                m = read_json(manifest_path) or {}
                if t_heavy_cleared is None and m.get("heavy_cutover_pending") is False:
                    legacy_gone = not (fx["legacy"] / "ocr").exists()
                    legacy_gone = legacy_gone and not (fx["legacy"] / "trash").exists()
                    if legacy_gone:
                        t_heavy_cleared = time.monotonic()
                if relaunched_pid is None:
                    relaunched_pid = find_relaunched(baseline_pids, proc.pid, work.name)
                if proc.poll() is not None and "main_exit_poll" not in evidence:
                    evidence["main_exit_poll"] = poll_i
                if (not reprobed
                        and t_heavy_cleared is not None and proc.poll() is not None
                        and time.monotonic() - t_heavy_cleared > 15):
                    # Exercise a deliberate user reopen separately from the automatic
                    # relaunch attempt; a process command line alone is not a reopened vault.
                    reprobed = True
                    if relaunched_pid is not None:
                        kill_tree(relaunched_pid, baseline_pids)
                    proc = subprocess.Popen(cmd, env=env, shell=False,
                                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    ws2 = cdp_ready(port, timeout_s=60.0)
                    if not ws2:
                        raise RuntimeError("same-profile reopen did not expose CDP")
                    browser = pw.chromium.connect_over_cdp(ws2)
                    page = browser.contexts[0].pages[0]
                    dismiss_trust(page)
                    page.wait_for_function(
                        """expected => window.app?.vault?.adapter?.basePath === expected &&
                            !!window.app?.plugins?.plugins?.paperforge""",
                        arg=str(vault), timeout=60000,
                    )
                    cdp_alive_after = True
                    evidence["notes"].append("manual reopen verified against live vault path")
                heal_done = m.get("heal_pending") is False
                sync_done = m.get("post_upgrade_sync_pending") is False
                if cdp_alive_after and heal_done and sync_done:
                    break
                time.sleep(2)
            evidence["relaunched_pid"] = relaunched_pid
            evidence["cdp_alive_after"] = cdp_alive_after
            if t_apply is not None and t_heavy_cleared is not None:
                delta_ms = round((t_heavy_cleared - t_apply) * 1000)
                evidence["timings_ms"]["confirm_to_heavy_cleared"] = delta_ms
            evidence["final_manifest"] = read_json(manifest_path) or {}
            try:
                browser.close()
            except Exception:
                pass
        m = evidence.get("final_manifest") or {}
        check("heavy-flag-cleared", m.get("heavy_cutover_pending") is False,
              f"heavy_cutover_pending={m.get('heavy_cutover_pending')}")
        legacy = fx["legacy"]
        source_moved = not (legacy / "ocr").exists() and not (legacy / "trash").exists()
        check("source-moved", source_moved, f"legacy={legacy}")
        hashes_ok = True
        for key, want in fx["ocr_hashes"].items():
            dst = vault / ".paperforge" / "ocr" / key / "json" / "result.json"
            if not dst.is_file() or sha256_file(dst) != want:
                hashes_ok = False
        check("moved-hashes-preserved", hashes_ok, str(list(fx["ocr_hashes"])))
        note = vault / "Personal" / "MyNotes.md"
        note_ok = note.is_file() and sha256_file(note) == fx["personal_note_hash"]
        check("personal-note-preserved", note_ok, str(note))
        backups_root = vault / ".paperforge" / "backups"
        backups_after = sorted(p.name for p in backups_root.glob("upgrade-*") if p.is_dir())
        check("no-extra-cutover-backup", backups_after == fx["backups_before"],
              f"before={fx['backups_before']} after={backups_after}")
        check("same-vault-reopen", cdp_alive_after,
              f"automatic_launch_pid={relaunched_pid}; manual_reopen_verified={cdp_alive_after}")
        check("heal-completed", m.get("heal_pending") is False,
              f"heal_pending={m.get('heal_pending')}")
        check("first-sync-completed", m.get("post_upgrade_sync_pending") is False,
              f"post_upgrade_sync_pending={m.get('post_upgrade_sync_pending')}")
        db = db_row_counts(vault)
        evidence["db"] = db
        index = read_json(vault / ".paperforge" / "indexes" / "formal-library.json") or {}
        rows = index.get("items", [])
        synced = any(row.get("zotero_key") == "ZOTKEY01" for row in rows)
        check("zotero-paper-indexed", synced, f"formal index rows={len(rows)}")
        check("legacy-ocr-catalogued", db.get("tables", {}).get("ocr_catalog") == args.heavy_entries,
              json.dumps(db)[:300])
        for name, argv, expected in (
            ("zotero-paper-searchable", ["search", "Cartilage Hydrogel", "--json"], "ZOTKEY01"),
            ("legacy-fulltext-readable", ["read", "ZOTKEY01", "--source", "fulltext", "--json"],
             "Preserved migration fixture text."),
        ):
            result = subprocess.run(
                [str(args.python.resolve()), "-I", "-m", "paperforge", "--vault", str(vault), *argv],
                capture_output=True, text=True, encoding="utf-8", timeout=30)
            check(name, result.returncode == 0 and expected in result.stdout,
                  f"exit={result.returncode}; expected={expected!r}")
        check("candidate-daemon-unchanged",
              sha256_file(daemon_dst) == sha256_file(daemon_src), str(daemon_dst))
    except Exception as exc:
        import traceback
        evidence["error"] = repr(exc)
        evidence["traceback"] = traceback.format_exc()[-3000:]
        check("runner-error", False, repr(exc))
    finally:
        if relaunched_pid is not None:
            kill_tree(relaunched_pid, baseline_pids)
        if proc is not None:
            evidence["launched_main_exited"] = proc.poll() is not None
            kill_tree(proc.pid, baseline_pids)
            try:
                proc.wait(timeout=10)
            except Exception:
                pass
        evidence["finished_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
        evidence["kept_sandbox"] = bool(args.keep)
        if args.keep:
            evidence["sandbox"] = str(work)
        (out / "runner-evidence.json").write_text(
            json.dumps(evidence, indent=2, default=str), encoding="utf-8")
        if not args.keep:
            # Disposable sandbox only: remove bottom-up so a locked transient
            # file retries instead of aborting evidence handling.
            for _attempt in range(3):
                if not work.exists():
                    break
                for path in sorted(work.rglob("*"), key=lambda p: len(p.parts), reverse=True):
                    try:
                        path.unlink(missing_ok=True) if path.is_file() or path.is_symlink() else path.rmdir()
                    except OSError:
                        pass
                try:
                    work.rmdir()
                except OSError:
                    pass
                time.sleep(1)
    all_ok = bool(evidence["checks"]) and all(c["ok"] for c in evidence["checks"])
    print(f"evidence: {out / 'runner-evidence.json'}")
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())