#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""13-Axis Extreme Adversarial Stress-Test Suite for PaperForge VaultHealthEngine (FS-2026-008C).

Runs against the real compiled `paperforge-daemon.exe` (Medium-IL installed
binary by default, or `--bin <path>`). Never modifies user files in the live
vault specified via `PF_STRESS_LIVE_VAULT` (Axis 10 is strictly read-only).
All destructive tests run inside isolated temp vaults under `PF_STRESS_ROOT` and
clean up in `finally` (unlinking Windows junctions via `cmd /c rmdir` first).
"""

from __future__ import annotations

import argparse
import ctypes
import hashlib
import json
import os
import pathlib
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
import traceback

DEFAULT_BIN = str(
    pathlib.Path.home() / ".paperforge" / "bin" / ("paperforge-daemon.exe" if os.name == "nt" else "paperforge-daemon")
)
LIVE_VAULT = os.environ.get("PF_STRESS_LIVE_VAULT", "")
STRESS_ROOT = pathlib.Path(os.environ.get("PF_STRESS_ROOT") or pathlib.Path(os.environ.get("TMP", "/tmp")) / "pf_health_stress")

RESULTS: list[tuple[str, str, float, str]] = []


def record(axis: str, ok: bool, elapsed_ms: float, summary: str) -> None:
    st = "PASS" if ok else "FAIL"
    RESULTS.append((axis, st, elapsed_ms, summary))
    print(f"[{st}] {axis} ({elapsed_ms:.0f}ms): {summary}", flush=True)


def unlink_junctions_and_rmtree(path: pathlib.Path) -> None:
    if not path.exists():
        return
    for root, dirs, _files in os.walk(path, topdown=True):
        for d in list(dirs):
            full = pathlib.Path(root) / d
            try:
                st = os.lstat(full)
                if getattr(st, "st_file_attributes", 0) & 0x0400:
                    subprocess.run(["cmd", "/c", "rmdir", str(full)], capture_output=True, timeout=5)
                    dirs.remove(d)
            except Exception:
                pass
    shutil.rmtree(path, ignore_errors=True)


class DaemonClient:
    def __init__(self, bin_path: str):
        self.bin_path = bin_path
        env = os.environ.copy()
        tmp = STRESS_ROOT / "tmp"
        tmp.mkdir(parents=True, exist_ok=True)
        env["TMP"] = str(tmp)
        env["TEMP"] = str(tmp)
        self.proc = subprocess.Popen(
            [bin_path, "--stdio"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
        )
        self._lock = threading.Lock()
        self._rid = 0

    def call(self, req: dict, timeout: float = 300.0) -> tuple[dict, dict | str | None, float]:
        with self._lock:
            self._rid += 1
            rid = self._rid
            req = dict(req)
            req["id"] = rid
            t0 = time.perf_counter()
            self.proc.stdin.write(json.dumps(req, ensure_ascii=False) + "\n")
            self.proc.stdin.flush()
            deadline = time.time() + timeout
            while time.time() < deadline:
                line = self.proc.stdout.readline()
                if not line:
                    return {"ok": False, "stderr": "EOF"}, None, (time.perf_counter() - t0) * 1000
                line = line.strip()
                if not line:
                    continue
                try:
                    resp = json.loads(line)
                except Exception:
                    continue
                if resp.get("id") == rid:
                    ms = (time.perf_counter() - t0) * 1000
                    so = (resp.get("stdout") or "").strip()
                    pay = None
                    if so:
                        try:
                            pay = json.loads(so)
                        except Exception:
                            pay = so
                    return resp, pay, ms
            return {"ok": False, "stderr": "TIMEOUT"}, None, (time.perf_counter() - t0) * 1000

    def rss_mb(self) -> float:
        try:
            cp = subprocess.run(
                ["powershell", "-NoProfile", "-Command", f"(Get-Process -Id {self.proc.pid}).WorkingSet64"],
                capture_output=True, text=True, timeout=10,
            )
            return int(cp.stdout.strip()) / (1024 * 1024)
        except Exception:
            return -1.0

    def close(self) -> None:
        try:
            self.call({"op": "shutdown"}, timeout=5)
        except Exception:
            pass
        try:
            self.proc.stdin.close()
            self.proc.wait(timeout=5)
        except Exception:
            self.proc.kill()


def mk_vault(name: str, extra_cfg: dict | None = None) -> pathlib.Path:
    vp = STRESS_ROOT / name
    unlink_junctions_and_rmtree(vp)
    (vp / ".paperforge" / "indexes").mkdir(parents=True, exist_ok=True)
    (vp / "Resources" / "Literature").mkdir(parents=True, exist_ok=True)
    cfg = {
        "schema_version": 2,
        "vault_config": {
            "system_dir": ".paperforge",
            "resources_dir": "Resources",
            "literature_dir": "Resources/Literature",
        },
        "domain_mode": "per_collection",
        "vector_db_provider_type": "openai_sdk",
    }
    if extra_cfg:
        cfg.update(extra_cfg)
    (vp / "paperforge.json").write_text(json.dumps(cfg, ensure_ascii=False), encoding="utf-8")
    return vp


def zkey(i: int) -> str:
    return f"P{i:07d}"


def sha256_file(p: pathlib.Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def axis1_hyperscale_5000(d: DaemonClient) -> None:
    t0 = time.perf_counter()
    vp = mk_vault("axis1_5000")
    lit = vp / "Resources" / "Literature"
    dom = lit / "Ortho"
    nest = lit / "Literature"
    dom.mkdir(parents=True, exist_ok=True)
    nest.mkdir(parents=True, exist_ok=True)

    N = 5000
    trap_indices = {17, 1001, 2500, 3999, 4998}
    canon_hashes = {}
    for i in range(N):
        k = zkey(i)
        ws = dom / f"{k} - Paper {i}"
        nws = nest / f"{k} - Paper {i}"
        ws.mkdir(exist_ok=True)
        nws.mkdir(exist_ok=True)
        canon_txt = f"---\nzotero_key: {k}\n---\n# Paper Title {i}\n- Collection: Ortho\n\nShared body line {i}.\n"
        cpath = ws / f"{k}.md"
        cpath.write_text(canon_txt, encoding="utf-8")
        if i in trap_indices:
            canon_hashes[k] = sha256_file(cpath)
            leg_txt = f"---\nzotero_key: {k}\n---\n# Paper Title {i}\n- Collection: Ortho\n\nShared body line {i}.\nUnique human insight {i}!\n"
        elif i % 3 == 0:
            # Title-case variance (must be classified SAFE!)
            leg_txt = f"---\nzotero_key: {k}\n---\n# paper title {i}.\n- Collection: Ortho, Ortho/Sub\n\nShared body line {i}.\n"
        else:
            leg_txt = canon_txt
        (ws / f"{k} - Paper {i}.md").write_text(leg_txt, encoding="utf-8")
        (nws / f"{k}.md").write_text(leg_txt, encoding="utf-8")
        (ws / "paper-meta.json").write_text('{"k":"' + k + '"}', encoding="utf-8")

    # fast scan < 500ms
    rf, pf, mf = d.call({"op": "health.scan", "vault": str(vp), "mode": "fast"})
    fast_inner = (pf or {}).get("data", {}).get("elapsed_ms", 99999)

    # deep scan
    rd, pd, md = d.call({"op": "health.scan", "vault": str(vp), "mode": "deep"})
    findings = (pd or {}).get("data", {}).get("findings", [])
    leg_t2 = [f for f in findings if f["check_id"] == "workspace.coexisting_legacy_note" and f["tier"] == 2]
    leg_t3 = [f for f in findings if f["check_id"] == "workspace.coexisting_legacy_note" and f["tier"] == 3]
    nest_t2 = [f for f in findings if f["check_id"] == "workspace.nested_same_name_dir" and f["tier"] == 2]
    nest_t3 = [f for f in findings if f["check_id"] == "workspace.nested_same_name_dir" and f["tier"] == 3]

    # apply confirm_tier2=true
    ra, pa, ma = d.call({"op": "health.apply", "vault": str(vp), "confirm_tier2": True}, timeout=300)
    batches = (pa or {}).get("data", {}).get("trash_batch_ids", [])

    # verify traps and canonical notes intact
    traps_ok = all(
        (dom / f"{zkey(i)} - Paper {i}" / f"{zkey(i)} - Paper {i}.md").is_file()
        and (nest / f"{zkey(i)} - Paper {i}" / f"{zkey(i)}.md").is_file()
        and sha256_file(dom / f"{zkey(i)} - Paper {i}" / f"{zkey(i)}.md") == canon_hashes[zkey(i)]
        for i in trap_indices
    )
    remaining_safe_leg = sum(
        1 for i in range(N) if i not in trap_indices and (dom / f"{zkey(i)} - Paper {i}" / f"{zkey(i)} - Paper {i}.md").exists()
    )
    remaining_safe_nest = sum(
        1 for i in range(N) if i not in trap_indices and (nest / f"{zkey(i)} - Paper {i}").exists()
    )
    canon_alive = sum(1 for i in range(N) if (dom / f"{zkey(i)} - Paper {i}" / f"{zkey(i)}.md").is_file())

    # idempotent second apply
    ra2, pa2, _ = d.call({"op": "health.apply", "vault": str(vp), "confirm_tier2": True}, timeout=120)
    batches2 = (pa2 or {}).get("data", {}).get("trash_batch_ids", [])

    ok = (
        fast_inner < 500
        and len(leg_t2) == 1 and leg_t2[0]["affected_count"] == 4995
        and len(leg_t3) == 1 and leg_t3[0]["affected_count"] == 5
        and len(nest_t2) == 1 and nest_t2[0]["affected_count"] == 4995
        and len(nest_t3) == 1 and nest_t3[0]["affected_count"] == 5
        and traps_ok
        and remaining_safe_leg == 0
        and remaining_safe_nest == 0
        and canon_alive == N
        and len(batches) >= 2
        and len(batches2) == 0
    )
    record(
        "Axis1_5000_Scale",
        ok,
        (time.perf_counter() - t0) * 1000,
        f"fast={fast_inner:.1f}ms deep={md:.0f}ms apply={ma:.0f}ms leg_t2={leg_t2[0]['affected_count'] if leg_t2 else -1} "
        f"leg_t3={leg_t3[0]['affected_count'] if leg_t3 else -1} nest_t2={nest_t2[0]['affected_count'] if nest_t2 else -1} "
        f"traps_ok={traps_ok} canon={canon_alive}/{N} rem_leg={remaining_safe_leg} rem_nest={remaining_safe_nest} re_batches={len(batches2)}",
    )
    unlink_junctions_and_rmtree(vp)


def axis2_adversarial_diff_fuzz(d: DaemonClient) -> None:
    t0 = time.perf_counter()
    vp = mk_vault("axis2_fuzz")
    dom = vp / "Resources" / "Literature" / "Ortho"
    dom.mkdir(parents=True, exist_ok=True)
    base_canon = "\ufeff---\r\nzotero_key: {k}\r\nimpact_factor: 5.0\r\n---\r\n# Sample Title {i}\r\n- Zotero Key: `{k}`\r\n- Collection: `Ortho`\r\n\r\nParagraph one.\r\nParagraph two.\r\n"

    # Build 105 cases: 80 MUST BE T3 (unique), 25 MUST BE T2 (safe)
    must_protect = []
    must_safe = []
    idx = 0
    def add_case(canon: str, legacy: str | bytes, expect_safe: bool):
        nonlocal idx
        idx += 1
        k = f"F{idx:07d}"
        ws = dom / f"{k} - Case {idx}"
        ws.mkdir(parents=True, exist_ok=True)
        (ws / f"{k}.md").write_text(canon.format(k=k, i=idx), encoding="utf-8")
        lp = ws / f"{k} - Case {idx}.md"
        if isinstance(legacy, bytes):
            lp.write_bytes(legacy)
        else:
            lp.write_text(legacy.format(k=k, i=idx), encoding="utf-8")
        (must_safe if expect_safe else must_protect).append(k)

    # 80 adversarial unique cases
    unique_payloads = [
        "!", "好", "TODO check p-value", "- Bullet note", "> [!note] callout",
        "[^1]: footnote", "$E=mc^2$", "🧪 emoji test", "日本語テスト", "café naïve résumé",
        "```python\nprint(1)\n```", "## Different H2", "## sample title {i}",
        "Paragraph one. Extra sentence.", "0.05 -> 0.01", "https://example.com",
        "Table | A | B |", "1. numbered step", "*italic* note", "**bold** claim",
    ]
    for rep in range(4):
        for p in unique_payloads:
            add_case(base_canon, base_canon + f"\n{p} r{rep}\n", False)
    # Plus edited H1, empty canonical, invalid UTF-8
    add_case(base_canon, base_canon.replace("# Sample Title {i}", "# Edited Real Title {i}"), False)
    add_case("---\nzotero_key: {k}\n---\n", base_canon, False)
    add_case(base_canon, b"\xff\xfe\x80\x81invalid-utf8", False)

    # 25 safe template/whitespace/BOM/CRLF/H1-case cases
    for rep in range(25):
        if rep % 3 == 0:
            leg = base_canon.replace("\r\n", "\n").replace("\ufeff", "").replace("# Sample Title {i}", "# sample title {i}.").replace("impact_factor: 5.0", 'impact_factor: "4.8"').replace("- Collection: `Ortho`", "- Collection: Ortho, Ortho/Review")
        elif rep % 3 == 1:
            leg = base_canon.replace("Paragraph one.", "  Paragraph   one.  ")
        else:
            leg = base_canon.replace("`{k}`", "`{k}`").replace("- Zotero Key: `{k}`", "- 作者：Test Author\n- DOI：10.1000/xyz\n- 影响因子：5.0")
        add_case(base_canon, leg, True)

    _, pd, _ = d.call({"op": "health.scan", "vault": str(vp), "mode": "deep"})
    findings = (pd or {}).get("data", {}).get("findings", [])
    t2 = next((f["affected_count"] for f in findings if f["check_id"] == "workspace.coexisting_legacy_note" and f["tier"] == 2), 0)
    t3 = next((f["affected_count"] for f in findings if f["check_id"] == "workspace.coexisting_legacy_note" and f["tier"] == 3), 0)

    d.call({"op": "health.apply", "vault": str(vp), "confirm_tier2": True})
    fn = sum(1 for k in must_protect if not (dom / f"{k} - Case {int(k[1:])}" / f"{k} - Case {int(k[1:])}.md").exists())
    fp = sum(1 for k in must_safe if (dom / f"{k} - Case {int(k[1:])}" / f"{k} - Case {int(k[1:])}.md").exists())
    ok = (fn == 0 and fp == 0 and t2 == len(must_safe) and t3 == len(must_protect))
    record("Axis2_108_Diff_Fuzz", ok, (time.perf_counter() - t0) * 1000, f"cases={idx} safe={t2}/{len(must_safe)} protect={t3}/{len(must_protect)} false_neg={fn} false_pos={fp}")
    unlink_junctions_and_rmtree(vp)


def axis3_toctou_race(d: DaemonClient) -> None:
    t0 = time.perf_counter()
    vp = mk_vault("axis3_toctou")
    ws = vp / "Resources" / "Literature" / "Ortho" / "T0000001 - Race"
    ws.mkdir(parents=True, exist_ok=True)
    (ws / "T0000001.md").write_text("# Race Title\n\nOriginal.\n", encoding="utf-8")
    leg = ws / "T0000001 - Race.md"
    leg.write_text("# Race Title\n\nOriginal.\n", encoding="utf-8")

    _, pd, _ = d.call({"op": "health.scan", "vault": str(vp), "mode": "deep"})
    fid = next(f["finding_id"] for f in (pd or {})["data"]["findings"] if f["check_id"] == "workspace.coexisting_legacy_note")

    # Mutate right before apply
    leg.write_text("# Race Title\n\nOriginal.\n\nCRITICAL LAST-SECOND USER EDIT!\n", encoding="utf-8")
    d.call({"op": "health.apply", "vault": str(vp), "finding_ids": [fid], "confirm_tier2": True})
    alive = leg.is_file() and "CRITICAL LAST-SECOND USER EDIT!" in leg.read_text(encoding="utf-8")
    record("Axis3_TOCTOU_Race", alive, (time.perf_counter() - t0) * 1000, f"edited_file_protected={alive}")
    unlink_junctions_and_rmtree(vp)


def axis4_ntfs_junction_canary(d: DaemonClient) -> None:
    t0 = time.perf_counter()
    canary_dir = STRESS_ROOT / "axis4_outside_canary"
    unlink_junctions_and_rmtree(canary_dir)
    canary_dir.mkdir(parents=True, exist_ok=True)
    canary = canary_dir / "canary_secret.txt"
    canary.write_text("DO_NOT_TOUCH_CANARY", encoding="utf-8")

    vp = mk_vault("axis4_junction")
    nest = vp / "Resources" / "Literature" / "Literature"
    nest.mkdir(parents=True, exist_ok=True)
    junc = nest / "J0000001 - Evil Junction"
    subprocess.run(["cmd", "/c", "mklink", "/J", str(junc), str(canary_dir)], capture_output=True, check=True)

    # Also plant 1 safe sibling to verify partial-safe skips junction and archives safe sibling
    s_act = vp / "Resources" / "Literature" / "Ortho" / "S0000001 - Safe"
    s_nest = nest / "S0000001 - Safe"
    s_act.mkdir(parents=True, exist_ok=True)
    s_nest.mkdir(parents=True, exist_ok=True)
    (s_act / "S0000001.md").write_text("# Safe\n\nText.\n", encoding="utf-8")
    (s_nest / "S0000001.md").write_text("# Safe\n\nText.\n", encoding="utf-8")

    d.call({"op": "health.scan", "vault": str(vp), "mode": "deep"})
    d.call({"op": "health.apply", "vault": str(vp), "confirm_tier2": True})

    canary_ok = canary.is_file() and canary.read_text(encoding="utf-8") == "DO_NOT_TOUCH_CANARY"
    safe_archived = not s_nest.exists()
    record("Axis4_NTFS_Junction_Canary", canary_ok and safe_archived, (time.perf_counter() - t0) * 1000, f"canary_intact={canary_ok} safe_sibling_archived={safe_archived}")
    unlink_junctions_and_rmtree(vp)
    unlink_junctions_and_rmtree(canary_dir)


def axis5_concurrent_rpc_storm(bin_path: str) -> None:
    t0 = time.perf_counter()
    vp = mk_vault("axis5_storm")
    dom = vp / "Resources" / "Literature" / "Ortho"
    nest = vp / "Resources" / "Literature" / "Literature"
    for i in range(60):
        k = zkey(i)
        ws = dom / f"{k} - S{i}"
        nws = nest / f"{k} - S{i}"
        ws.mkdir(parents=True, exist_ok=True)
        nws.mkdir(parents=True, exist_ok=True)
        txt = f"# Storm {i}\n\nLine {i}.\n"
        (ws / f"{k}.md").write_text(txt, encoding="utf-8")
        (ws / f"{k} - S{i}.md").write_text(txt, encoding="utf-8")
        (nws / f"{k}.md").write_text(txt, encoding="utf-8")

    errors: list[str] = []
    clients = [DaemonClient(bin_path) for _ in range(4)]

    def worker(idx: int):
        c = clients[idx % len(clients)]
        try:
            ops = [
                {"op": "health.scan", "vault": str(vp), "mode": "fast"},
                {"op": "health.scan", "vault": str(vp), "mode": "deep"},
                {"op": "health.apply", "vault": str(vp), "confirm_tier2": True},
                {"op": "health.dismiss", "vault": str(vp), "finding_id": f"hf_storm_{idx}", "scope": "until_changed"},
                {"op": "health.history", "vault": str(vp), "limit": 20},
                {"op": "ping"},
            ]
            op = ops[idx % len(ops)]
            r, _, _ = c.call(op, timeout=60)
            if op["op"] == "ping" and not r.get("ok"):
                errors.append(f"ping failed: {r}")
            elif not r.get("ok") and "BARRIER" not in str(r):
                # Under contention we tolerate clean errors, just forbid EOF/panic/timeout
                if r.get("stderr") in ("EOF", "TIMEOUT"):
                    errors.append(f"op={op['op']} fatal={r}")
        except Exception as e:
            errors.append(str(e))

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(20)]
    for th in threads:
        th.start()
    for th in threads:
        th.join(timeout=90)
    for c in clients:
        c.close()

    canon_alive = sum(1 for i in range(60) if (dom / f"{zkey(i)} - S{i}" / f"{zkey(i)}.md").is_file())
    # Verify JSON/JSONL integrity
    audit_p = vp / ".paperforge" / "logs" / "health-audit.jsonl"
    audit_ok = True
    if audit_p.is_file():
        for line in audit_p.read_text(encoding="utf-8").splitlines():
            if line.strip():
                json.loads(line)
    dis_p = vp / ".paperforge" / "config" / "health-dismissals.json"
    dis_ok = True
    if dis_p.is_file():
        json.loads(dis_p.read_text(encoding="utf-8"))

    ok = len(errors) == 0 and canon_alive == 60 and audit_ok and dis_ok
    record("Axis5_20Way_Concurrent_Storm", ok, (time.perf_counter() - t0) * 1000, f"errors={len(errors)} canon={canon_alive}/60 audit_ok={audit_ok} dis_ok={dis_ok}")
    unlink_junctions_and_rmtree(vp)


def axis6_windows_exclusive_lock(d: DaemonClient) -> None:
    t0 = time.perf_counter()
    vp = mk_vault("axis6_lock")
    dom = vp / "Resources" / "Literature" / "Ortho"
    for i in range(50):
        k = zkey(i)
        ws = dom / f"{k} - L{i}"
        ws.mkdir(parents=True, exist_ok=True)
        txt = f"# Lock {i}\n\nLine {i}.\n"
        (ws / f"{k}.md").write_text(txt, encoding="utf-8")
        (ws / f"{k} - L{i}.md").write_text(txt, encoding="utf-8")

    locked_path = dom / f"{zkey(10)} - L10" / f"{zkey(10)} - L10.md"
    k32 = ctypes.windll.kernel32
    # GENERIC_READ|WRITE, dwShareMode=0 (FILE_SHARE_NONE), OPEN_EXISTING
    h = k32.CreateFileW(str(locked_path), 0xC0000000, 0, None, 3, 0x80, None)
    assert h not in (-1, 0xFFFFFFFFFFFFFFFF), "failed to acquire exclusive test lock"
    try:
        _, pa, _ = d.call({"op": "health.apply", "vault": str(vp), "confirm_tier2": True})
        still_locked = locked_path.is_file()
        moved_cnt = sum(1 for i in range(50) if i != 10 and not (dom / f"{zkey(i)} - L{i}" / f"{zkey(i)} - L{i}.md").exists())
    finally:
        k32.CloseHandle(ctypes.c_void_p(h))

    # Release lock & re-apply -> last 1 cleaned cleanly!
    _, pa2, _ = d.call({"op": "health.apply", "vault": str(vp), "confirm_tier2": True})
    final_rem = sum(1 for i in range(50) if (dom / f"{zkey(i)} - L{i}" / f"{zkey(i)} - L{i}.md").exists())

    ok = still_locked and moved_cnt == 49 and final_rem == 0
    record("Axis6_Win_Exclusive_Lock", ok, (time.perf_counter() - t0) * 1000, f"locked_kept={still_locked} first_moved={moved_cnt}/49 after_unlock_rem={final_rem}")
    unlink_junctions_and_rmtree(vp)


def axis7_corrupt_fail_closed(d: DaemonClient) -> None:
    t0 = time.perf_counter()
    # 7a. Corrupt JSON config
    v1 = mk_vault("axis7_corrupt_cfg")
    (v1 / "paperforge.json").write_text("{corrupt json!!!", encoding="utf-8")
    r1, p1, _ = d.call({"op": "health.scan", "vault": str(v1), "mode": "deep"})
    t3_cfg = any(f["check_id"] == "config.schema_or_secrets" and f["tier"] == 3 for f in (p1 or {}).get("data", {}).get("findings", []))
    cfg_kept = (v1 / "paperforge.json").read_text(encoding="utf-8") == "{corrupt json!!!"

    # 7b. Garbage SQLite DB
    v2 = mk_vault("axis7_garbage_db")
    (v2 / ".paperforge" / "indexes" / "formal-library.json").write_text('{"items":[{"zotero_key":"A1"}]}', encoding="utf-8")
    (v2 / ".paperforge" / "indexes" / "paperforge.db").write_bytes(b"NOT_A_SQLITE_DB_" * 100)
    r2, p2, _ = d.call({"op": "health.scan", "vault": str(v2), "mode": "deep"})
    t3_db = any(f["check_id"] == "index.db_integrity_or_drift" and f["tier"] == 3 for f in (p2 or {}).get("data", {}).get("findings", []))

    # 7c. Torn audit JSONL + invalid dismissals JSON
    v3 = mk_vault("axis7_torn_logs")
    (v3 / ".paperforge" / "logs").mkdir(parents=True, exist_ok=True)
    (v3 / ".paperforge" / "logs" / "health-audit.jsonl").write_text('{"ok":true}\n{TORN_LINE\n', encoding="utf-8")
    (v3 / ".paperforge" / "config").mkdir(parents=True, exist_ok=True)
    (v3 / ".paperforge" / "config" / "health-dismissals.json").write_text("{bad", encoding="utf-8")
    r3, p3, _ = d.call({"op": "health.scan", "vault": str(v3), "mode": "deep"})
    rh, _, _ = d.call({"op": "health.history", "vault": str(v3), "limit": 10})

    ok = r1.get("ok") and t3_cfg and cfg_kept and r2.get("ok") and t3_db and r3.get("ok") and rh.get("ok")
    record("Axis7_Corrupt_Fail_Closed", ok, (time.perf_counter() - t0) * 1000, f"t3_cfg={t3_cfg} cfg_kept={cfg_kept} t3_db={t3_db} torn_ok={r3.get('ok') and rh.get('ok')}")
    for v in (v1, v2, v3):
        unlink_junctions_and_rmtree(v)


def axis8_frankenstein_convergence(d: DaemonClient) -> None:
    t0 = time.perf_counter()
    vp = mk_vault("axis8_frank", {"api_key": "sk-plaintext-test-123"})
    eng = vp / ".paperforge"
    lit = vp / "Resources" / "Literature"
    dom = lit / "Ortho"
    nest = lit / "Literature"
    dom.mkdir(parents=True, exist_ok=True)
    nest.mkdir(parents=True, exist_ok=True)

    # 1. Broken managed .base
    (vp / "Bases").mkdir(exist_ok=True)
    (vp / "Bases" / "pf-inbox.base").write_text(
        "# paperforge-managed: __pf_managed_inbox_v1__\nviews:\n- type: paperforge-table\nname: \"pf-inbox\"\n",
        encoding="utf-8",
    )
    # 2. Leftover migration journal
    (eng / ".migration-journal.json").write_text('{"step":"done"}', encoding="utf-8")
    # 3. Orphan legacy note rename
    ows = dom / "ORP11111 - OnlyOld"
    ows.mkdir()
    (ows / "ORP11111 - OnlyOld.md").write_text("# Old Only\n\nBody.\n", encoding="utf-8")
    # 4. Safe coexisting legacy + nested dir
    sws = dom / "SAF11111 - Safe"
    snws = nest / "SAF11111 - Safe"
    sws.mkdir(); snws.mkdir()
    (sws / "SAF11111.md").write_text("# Safe\n\nBody.\n", encoding="utf-8")
    (sws / "SAF11111 - Safe.md").write_text("# safe\n\nBody.\n", encoding="utf-8")
    (snws / "SAF11111.md").write_text("# Safe\n\nBody.\n", encoding="utf-8")
    # 5. Unique prose T3 trap
    uws = dom / "UNQ11111 - Trap"
    uws.mkdir()
    (uws / "UNQ11111.md").write_text("# Trap\n\nNew.\n", encoding="utf-8")
    (uws / "UNQ11111 - Trap.md").write_text("# Trap\n\nNew.\n\nKeep me!\n", encoding="utf-8")
    # 6. DB with bloat (>10MB freelist) + 1 orphan paper
    dbp = eng / "indexes" / "paperforge.db"
    conn = sqlite3.connect(dbp)
    conn.execute("CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, title TEXT, ocr_status TEXT, main_note_path TEXT, note_path TEXT, paper_root TEXT, fulltext_path TEXT, updated_at TEXT)")
    conn.execute("INSERT INTO papers VALUES ('SAF11111','Safe','pending','','','','','')")
    conn.execute("INSERT INTO papers VALUES ('GHST9999','Ghost','pending','','','','','')")
    conn.execute("CREATE TABLE pad (x BLOB)")
    conn.executemany("INSERT INTO pad VALUES (?)", [(b"Z" * 100_000,) for _ in range(130)])
    conn.execute("DELETE FROM pad")
    conn.commit()
    conn.close()
    (eng / "indexes" / "formal-library.json").write_text(
        json.dumps({"items": [{"zotero_key": "SAF11111", "title": "Safe", "domain": "Ortho"}]}),
        encoding="utf-8",
    )

    _, pre, _ = d.call({"op": "health.scan", "vault": str(vp), "mode": "deep"})
    pre_checks = sorted({f["check_id"] for f in (pre or {}).get("data", {}).get("findings", [])})
    _, app, _ = d.call({"op": "health.apply", "vault": str(vp), "confirm_tier2": True}, timeout=120)
    applied_ids = sorted({a["check_id"] for a in (app or {}).get("data", {}).get("applied", [])})
    _, post, _ = d.call({"op": "health.scan", "vault": str(vp), "mode": "deep"})
    post_t12 = [f["check_id"] for f in (post or {}).get("data", {}).get("findings", []) if f["tier"] in (0, 1, 2)]
    trap_kept = (uws / "UNQ11111 - Trap.md").is_file()
    orphan_renamed = (ows / "ORP11111.md").is_file()
    journal_gone = not (eng / ".migration-journal.json").exists()
    ok = trap_kept and orphan_renamed and journal_gone and len(applied_ids) >= 5 and len(post_t12) == 0
    record("Axis8_Frankenstein_Converge", ok, (time.perf_counter() - t0) * 1000, f"pre={len(pre_checks)} applied={applied_ids} post_t012={post_t12} trap_kept={trap_kept}")
    unlink_junctions_and_rmtree(vp)


def axis9_50cycle_soak(bin_path: str) -> None:
    t0 = time.perf_counter()
    vp = mk_vault("axis9_soak")
    dom = vp / "Resources" / "Literature" / "Ortho"
    for i in range(1000):
        k = zkey(i)
        ws = dom / f"{k} - Soak"
        ws.mkdir(parents=True, exist_ok=True)
        txt = f"# Soak {i}\n\nLine.\n"
        (ws / f"{k}.md").write_text(txt, encoding="utf-8")
        (ws / f"{k} - Soak.md").write_text(txt, encoding="utf-8")

    c = DaemonClient(bin_path)
    try:
        # warmup
        c.call({"op": "health.scan", "vault": str(vp), "mode": "fast"})
        c.call({"op": "health.scan", "vault": str(vp), "mode": "deep"})
        rss_start = c.rss_mb()
        times = []
        for _ in range(50):
            _, _, msf = c.call({"op": "health.scan", "vault": str(vp), "mode": "fast"})
            _, _, msd = c.call({"op": "health.scan", "vault": str(vp), "mode": "deep"})
            times.append(msf + msd)
        rss_end = c.rss_mb()
    finally:
        c.close()

    growth = rss_end - rss_start if (rss_start > 0 and rss_end > 0) else 0.0
    ok = growth < 30.0
    record("Axis9_50Cycle_Soak", ok, (time.perf_counter() - t0) * 1000, f"rss={rss_start:.1f}->{rss_end:.1f}MB (delta={growth:+.1f}MB) avg_pair={sum(times)/len(times):.0f}ms")
    unlink_junctions_and_rmtree(vp)


def axis10_live_vault_readonly(d: DaemonClient) -> None:
    if not LIVE_VAULT or not pathlib.Path(LIVE_VAULT).is_dir():
        record("Axis10_Live_Vault_ReadOnly", True, 0, "skipped (PF_STRESS_LIVE_VAULT not set)")
        return
    t0 = time.perf_counter()
    _, pf, _ = d.call({"op": "health.scan", "vault": LIVE_VAULT, "mode": "fast"})
    fast_ms = (pf or {}).get("data", {}).get("elapsed_ms", 99999)
    _, pd, md = d.call({"op": "health.scan", "vault": LIVE_VAULT, "mode": "deep"})
    findings = (pd or {}).get("data", {}).get("findings", [])
    nest_t2 = next((f for f in findings if f["check_id"] == "workspace.nested_same_name_dir" and f["tier"] == 2), None)
    leg_t2 = next((f for f in findings if f["check_id"] == "workspace.coexisting_legacy_note" and f["tier"] == 2), None)
    leg_t3 = [f for f in findings if f["check_id"] == "workspace.coexisting_legacy_note" and f["tier"] == 3]
    nest_t3 = [f for f in findings if f["check_id"] == "workspace.nested_same_name_dir" and f["tier"] == 3]
    ok = (
        fast_ms < 500
        and nest_t2 is not None and nest_t2["affected_count"] == 972
        and leg_t2 is not None and leg_t2["affected_count"] == 972
        and len(leg_t3) == 0 and len(nest_t3) == 0
    )
    record(
        "Axis10_Live_Vault_ReadOnly",
        ok,
        (time.perf_counter() - t0) * 1000,
        f"fast={fast_ms:.1f}ms deep={md:.0f}ms nest_t2={nest_t2['affected_count'] if nest_t2 else -1} "
        f"leg_t2={leg_t2['affected_count'] if leg_t2 else -1} false_t3={len(leg_t3)+len(nest_t3)}",
    )


def axis11_unrecognized_user_files(d: DaemonClient) -> None:
    t0 = time.perf_counter()
    vp = mk_vault("axis11_unrecognized")
    lit = vp / "Resources" / "Literature"
    dom = lit / "Ortho"
    nest = lit / "Literature"
    clean_act = dom / "CLN11111 - Clean"
    extra_act = dom / "EXT22222 - Extra"
    clean_nest = nest / "CLN11111 - Clean"
    extra_nest = nest / "EXT22222 - Extra"
    custom_dir = nest / "我的综述草稿"
    for p in (clean_act, extra_act, clean_nest, extra_nest, custom_dir):
        p.mkdir(parents=True, exist_ok=True)

    (clean_act / "CLN11111.md").write_text("# Clean\n\nBody.\n", encoding="utf-8")
    (clean_nest / "CLN11111.md").write_text("# Clean\n\nBody.\n", encoding="utf-8")
    (clean_nest / ".paper-meta.json.abcd1234.tmp").write_text("{}", encoding="utf-8")
    (clean_nest / "paper-meta.json").write_text("{}", encoding="utf-8")

    (extra_act / "EXT22222.md").write_text("# Extra\n\nBody.\n", encoding="utf-8")
    (extra_nest / "EXT22222.md").write_text("# Extra\n\nBody.\n", encoding="utf-8")
    summary_p = extra_nest / "总结.md"
    pdf_p = extra_nest / "custom.pdf"
    draft_p = custom_dir / "draft.md"
    notes_p = nest / "notes.md"
    summary_p.write_text("Handwritten summary!\n", encoding="utf-8")
    pdf_p.write_bytes(b"%PDF-1.4\nCUSTOM_USER_PDF\n")
    draft_p.write_text("Chapter 1 draft\n", encoding="utf-8")
    notes_p.write_text("Scratch notes inside Literature/Literature\n", encoding="utf-8")

    pre_hashes = {
        str(p): sha256_file(p)
        for p in (summary_p, pdf_p, draft_p, notes_p)
    }

    _, pd, _ = d.call({"op": "health.scan", "vault": str(vp), "mode": "deep"})
    findings = (pd or {}).get("data", {}).get("findings", [])
    has_t2_clean = any(
        f["check_id"] == "workspace.nested_same_name_dir" and f["tier"] == 2 and f["affected_count"] == 1
        for f in findings
    )
    has_t3_protect = any(
        f["check_id"] == "workspace.nested_same_name_dir" and f["tier"] == 3
        for f in findings
    )

    d.call({"op": "health.apply", "vault": str(vp), "confirm_tier2": True})

    clean_archived = not clean_nest.exists()
    all_intact = all(
        pathlib.Path(k).is_file() and sha256_file(pathlib.Path(k)) == h
        for k, h in pre_hashes.items()
    )
    ok = has_t2_clean and has_t3_protect and clean_archived and all_intact
    record(
        "Axis11_Unrecognized_User_Files",
        ok,
        (time.perf_counter() - t0) * 1000,
        f"t2_clean={has_t2_clean} t3_protect={has_t3_protect} clean_archived={clean_archived} user_files_sha_intact={all_intact}",
    )
    unlink_junctions_and_rmtree(vp)


def axis12_5000_trash_restore_roundtrip(d: DaemonClient) -> None:
    t0 = time.perf_counter()
    vp = mk_vault("axis12_restore_5000")
    lit = vp / "Resources" / "Literature"
    dom = lit / "Ortho"
    nest = lit / "Literature"
    dom.mkdir(parents=True, exist_ok=True)
    nest.mkdir(parents=True, exist_ok=True)

    N = 5000
    expected_hashes: dict[str, str] = {}
    for i in range(N):
        k = zkey(i)
        ws = dom / f"{k} - 文献 {i}"
        nws = nest / f"{k} - 文献 {i}"
        ws.mkdir(exist_ok=True)
        nws.mkdir(exist_ok=True)
        txt = f"---\nzotero_key: {k}\n---\n# Title {i}\n\nShared body {i}.\n"
        (ws / f"{k}.md").write_text(txt, encoding="utf-8")
        nf = nws / f"{k}.md"
        nf.write_text(txt, encoding="utf-8")
        expected_hashes[str(nf)] = hashlib.sha256(nf.read_bytes()).hexdigest()

    # Warm VaultWorldManager cache BEFORE health.apply to verify instant invalidation!
    d.call({"op": "storage.snapshot", "vault": str(vp), "refresh": True})

    # Apply nested dir quarantine
    _, pa, ma = d.call(
        {
            "op": "health.apply",
            "vault": str(vp),
            "check_ids": ["workspace.nested_same_name_dir"],
            "confirm_tier2": True,
        },
        timeout=300,
    )
    batches = (pa or {}).get("data", {}).get("trash_batch_ids", [])
    if not batches:
        record("Axis12_5000_Trash_Restore_RoundTrip", False, (time.perf_counter() - t0) * 1000, f"no trash_batch_ids returned: {pa}")
        unlink_junctions_and_rmtree(vp)
        return
    bid = batches[0]

    # Immediately verify storage.snapshot (refresh=False!) sees the new Trash batch!
    _, ps, _ = d.call({"op": "storage.snapshot", "vault": str(vp), "refresh": False})
    trash_obj = (ps or {}).get("trash", {}) or {}
    groups = trash_obj.get("groups", []) or trash_obj.get("batches", []) or []
    cache_fresh = any(
        (g.get("group_id") == bid or g.get("id") == bid) for g in groups
    )
    archived_gone = sum(1 for p in expected_hashes if not pathlib.Path(p).exists())

    # Execute trash_restore for the batch
    _, pr, _ = d.call(
        {
            "op": "storage.op.start",
            "vault": str(vp),
            "action": "trash_restore",
            "group_id": bid,
        },
        timeout=120,
    )
    restore_started = bool((pr or {}).get("ok")) or pr is None

    # Poll until files finish restoring (up to 180s)
    deadline = time.time() + 180
    while time.time() < deadline:
        restored_cnt = sum(1 for p in expected_hashes if pathlib.Path(p).is_file())
        if restored_cnt == N:
            break
        time.sleep(0.5)

    # Verify byte-for-byte SHA-256 of ALL 5,000 restored files
    mismatched = 0
    missing = 0
    for p, exp in expected_hashes.items():
        fp = pathlib.Path(p)
        if not fp.is_file():
            missing += 1
        elif sha256_file(fp) != exp:
            mismatched += 1

    ok = (
        cache_fresh
        and archived_gone == N
        and restore_started
        and missing == 0
        and mismatched == 0
    )
    record(
        "Axis12_5000_Trash_Restore_RoundTrip",
        ok,
        (time.perf_counter() - t0) * 1000,
        f"apply={ma:.0f}ms batch={bid} cache_fresh={cache_fresh} archived={archived_gone}/{N} missing={missing} sha_mismatch={mismatched}",
    )
    unlink_junctions_and_rmtree(vp)


def axis13_concurrency_lock_busy(d: DaemonClient) -> None:
    t0 = time.perf_counter()
    vp = mk_vault("axis13_apply_lock")
    lock_p = vp / ".paperforge" / "health.apply.lock"
    lock_p.parent.mkdir(parents=True, exist_ok=True)
    lock_p.write_text("held-by-test", encoding="utf-8")

    # Acquire exclusive Windows advisory byte lock matching platform::acquire_advisory_lock
    k32 = ctypes.windll.kernel32
    class OVERLAPPED(ctypes.Structure):
        _fields_ = [
            ("Internal", ctypes.c_void_p),
            ("InternalHigh", ctypes.c_void_p),
            ("Offset", ctypes.c_uint32),
            ("OffsetHigh", ctypes.c_uint32),
            ("hEvent", ctypes.c_void_p),
        ]
    ov = OVERLAPPED()
    h = k32.CreateFileW(str(lock_p), 0xC0000000, 0x3, None, 3, 0x80, None)
    assert h not in (-1, 0xFFFFFFFFFFFFFFFF), "failed to open test lock file"
    locked = bool(k32.LockFileEx(ctypes.c_void_p(h), 0x3, 0, 1, 0, ctypes.byref(ov)))
    assert locked, "failed to acquire test LockFileEx"
    try:
        r, p, _ = d.call({"op": "health.apply", "vault": str(vp), "dry_run": False})
        err_code = (
            ((p or {}).get("error") or {}).get("code", "")
            if isinstance(p, dict)
            else ""
        )
        ok = (not r.get("ok") or (isinstance(p, dict) and p.get("ok") is False)) and err_code == "HEALTH_APPLY_BUSY"
    finally:
        k32.UnlockFileEx(ctypes.c_void_p(h), 0, 1, 0, ctypes.byref(ov))
        k32.CloseHandle(ctypes.c_void_p(h))

    # After releasing lock, apply must succeed cleanly
    r2, p2, _ = d.call({"op": "health.apply", "vault": str(vp), "dry_run": False})
    after_ok = bool((p2 or {}).get("ok")) if isinstance(p2, dict) else bool(r2.get("ok"))

    record(
        "Axis13_Concurrency_Lock_Busy",
        ok and after_ok,
        (time.perf_counter() - t0) * 1000,
        f"busy_code={err_code} after_unlock_ok={after_ok}",
    )
    unlink_junctions_and_rmtree(vp)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", default=DEFAULT_BIN)
    args = ap.parse_args()
    STRESS_ROOT.mkdir(parents=True, exist_ok=True)
    d = DaemonClient(args.bin)
    try:
        for name, fn in [
            ("Axis1", lambda: axis1_hyperscale_5000(d)),
            ("Axis2", lambda: axis2_adversarial_diff_fuzz(d)),
            ("Axis3", lambda: axis3_toctou_race(d)),
            ("Axis4", lambda: axis4_ntfs_junction_canary(d)),
            ("Axis5", lambda: axis5_concurrent_rpc_storm(args.bin)),
            ("Axis6", lambda: axis6_windows_exclusive_lock(d)),
            ("Axis7", lambda: axis7_corrupt_fail_closed(d)),
            ("Axis8", lambda: axis8_frankenstein_convergence(d)),
            ("Axis9", lambda: axis9_50cycle_soak(args.bin)),
            ("Axis10", lambda: axis10_live_vault_readonly(d)),
            ("Axis11", lambda: axis11_unrecognized_user_files(d)),
            ("Axis12", lambda: axis12_5000_trash_restore_roundtrip(d)),
            ("Axis13", lambda: axis13_concurrency_lock_busy(d)),
        ]:
            try:
                fn()
            except Exception as e:
                record(name, False, 0, f"EXCEPTION: {e} | {traceback.format_exc()[-240:]}")
    finally:
        d.close()
        unlink_junctions_and_rmtree(STRESS_ROOT)

    passed = sum(1 for _, st, _, _ in RESULTS if st == "PASS")
    failed = sum(1 for _, st, _, _ in RESULTS if st == "FAIL")
    print(f"\n=== STRESS SUMMARY: {passed}/{len(RESULTS)} PASSED, {failed} FAILED ===", flush=True)
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
