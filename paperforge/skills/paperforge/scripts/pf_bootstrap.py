"""PaperForge bootstrap — single entry point for agent to discover vault state.

No dependencies. Runs on ANY Python. Just reads paperforge.json + filesystem.

Usage:
    python pf_bootstrap.py              # auto-discover vault from CWD
    python pf_bootstrap.py --vault <path>

Output (JSON to stdout):
    {
        "ok": true,
        "vault_root": "D:\\...",
        "paths": {
            "literature_dir": "D:\\...\\Resources\\Literature",
            "paperforge_dir": "D:\\...\\.paperforge",
            "index_path": "D:\\...\\.paperforge\\indexes\\formal-library.json",
            "ocr_dir": "D:\\...\\.paperforge\\ocr",
            "exports_dir": "D:\\...\\.paperforge\\exports"
        },
        "domains": ["domain1", "domain2"],
        "index_summary": {"domain1": 120, "domain2": 80},
        "methodology_index": [
            {"id": "parameter-window-audit", "description": "比较多个研究的参数和剂量反应"},
            ...
        ]
    }

If anything fails: ok=false, error explains why, and exits non-zero (1).
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from contextlib import suppress
from pathlib import Path


def _paperforge_home(home: Path | None = None) -> Path:
    """Resolve PaperForge home honoring PAPERFORGE_HOME (defaults to ~/.paperforge)."""
    if home is not None:
        return Path(home).expanduser().resolve()
    env_home = os.environ.get("PAPERFORGE_HOME", "").strip()
    if env_home:
        return Path(env_home).expanduser().resolve()
    return Path.home() / ".paperforge"


def _parse_skill_metadata() -> tuple[str, int | None]:
    skill_md = Path(__file__).resolve().parent.parent / "SKILL.md"
    if not skill_md.exists():
        return ("unknown", None)
    try:
        text = skill_md.read_text(encoding="utf-8")
    except Exception:
        return ("unknown", None)

    if not text.startswith("---"):
        return ("unknown", None)
    lines = text.splitlines()
    skill_version = "unknown"
    skill_api_version: int | None = None
    in_frontmatter = False
    for line in lines:
        if line.strip() == "---":
            if not in_frontmatter:
                in_frontmatter = True
                continue
            break
        if not in_frontmatter or ":" not in line:
            continue
        key, value = line.split(":", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key == "skill_version":
            skill_version = value
        elif key == "skill_api_version":
            with suppress(ValueError):
                skill_api_version = int(value)
    return (skill_version, skill_api_version)


def _find_paperforge_json(start: Path) -> Path | None:
    current = start.resolve()
    for _ in range(10):
        candidate = current / "paperforge.json"
        if candidate.exists():
            return candidate
        parent = current.parent
        if parent == current:
            break
        current = parent
    return None


def _find_v2_vault(start: Path) -> Path | None:
    current = start.resolve()
    for _ in range(10):
        if (current / ".paperforge").is_dir():
            return current
        parent = current.parent
        if parent == current:
            break
        current = parent
    return None


def _read_pf_config(pf_json: Path) -> dict:
    with open(pf_json, encoding="utf-8") as f:
        return json.load(f)


def _scan_methodology_archive(pf_root: Path) -> list[dict]:
    """Scan methodology archive directory for available method cards."""
    archive_dir = pf_root / "methodology" / "archive"
    if not archive_dir.exists():
        return []

    methods = []
    for f in sorted(archive_dir.glob("*.md")):
        try:
            text = f.read_text(encoding="utf-8")
            # Extract first heading as title, first paragraph after "Use when" as description
            title = ""
            description = ""
            in_use_when = False
            for line in text.split("\n"):
                stripped = line.strip()
                if stripped.startswith("# ") and not title:
                    title = stripped.lstrip("# ").strip()
                elif stripped.startswith("## Use when"):
                    in_use_when = True
                elif in_use_when and stripped and not stripped.startswith("#"):
                    description = stripped
                    in_use_when = False
            methods.append({
                "id": f.stem,
                "title": title or f.stem,
                "description": description or "(no description)",
            })
        except Exception:
            continue
    return methods


DEFAULTS = {
    "system_dir": ".paperforge",
    "resources_dir": "Resources",
    "literature_dir": "Literature",
    "control_dir": "LiteratureControl",
    "base_dir": "Bases",
}


def resolve_cfg(raw: dict, vault: Path | None = None) -> dict:
    """Resolve config with vault_config nested support, legacy flat keys, and v2 .paperforge default."""
    cfg = DEFAULTS.copy()
    has_explicit_system_dir = False
    nested = raw.get("vault_config", {})
    if isinstance(nested, dict):
        for k, v in nested.items():
            if v:
                cfg[k] = v
                if k == "system_dir":
                    has_explicit_system_dir = True
    for k in DEFAULTS:
        if raw.get(k):
            cfg[k] = raw[k]
            if k == "system_dir":
                has_explicit_system_dir = True
    if not has_explicit_system_dir and vault is not None:
        if (vault / ".paperforge").exists():
            cfg["system_dir"] = ".paperforge"
        elif (vault / "System" / "PaperForge").exists():
            cfg["system_dir"] = "System"
        else:
            cfg["system_dir"] = ".paperforge"
    return cfg


def _find_paperforge_daemon(pf_home: Path | None = None) -> tuple[str | None, str | None]:
    """Locate the native Rust `paperforge-daemon` binary and query its version."""
    candidates: list[Path] = []
    env_bin = os.environ.get("PAPERFORGE_DAEMON_BIN", "").strip()
    if env_bin:
        candidates.append(Path(env_bin))
    which_bin = shutil.which("paperforge-daemon")
    if which_bin:
        candidates.append(Path(which_bin))
    bin_dir = _paperforge_home(pf_home) / "bin"
    exe_names = ["paperforge-daemon.exe", "paperforge-daemon"] if sys.platform == "win32" else ["paperforge-daemon"]
    for name in exe_names:
        candidates.append(bin_dir / name)

    daemon_path: str | None = None
    for cand in candidates:
        if cand.is_file():
            daemon_path = str(cand.resolve())
            break
    if not daemon_path:
        return None, None

    daemon_version: str | None = None
    try:
        proc = subprocess.run(
            [daemon_path, "--version"],
            capture_output=True,
            text=True,
            timeout=10,
            encoding="utf-8",
            errors="replace",
        )
        if proc.returncode == 0:
            raw = (proc.stdout or proc.stderr).strip()
            if raw:
                parts = raw.split()
                daemon_version = parts[-1] if parts else raw
    except Exception:
        pass
    return daemon_path, daemon_version


def main() -> None:
    import argparse
    p = argparse.ArgumentParser(description="PaperForge bootstrap")
    p.add_argument("--vault", default=None, help="Vault root path (auto-detect if omitted)")
    p.add_argument("--json", action="store_true", help="Output JSON (default behavior)")
    args = p.parse_args()

    result: dict = {"ok": False}
    skill_version, skill_api_version = _parse_skill_metadata()
    pf_home = _paperforge_home()

    # --- 1. Find vault (supports paperforge.json and minimal v2 .paperforge vaults) ---
    pf_json: Path | None = None
    vault_arg = args.vault or os.environ.get("PAPERFORGE_VAULT", "").strip() or None
    if vault_arg:
        vault = Path(vault_arg).expanduser().resolve()
        candidate_json = vault / "paperforge.json"
        if candidate_json.exists():
            pf_json = candidate_json
        elif not (vault / ".paperforge").is_dir():
            result["error"] = f"Neither paperforge.json nor .paperforge found at {vault}"
            json.dump(result, sys.stdout, ensure_ascii=False, indent=2)
            sys.exit(1)
    else:
        pf_json = _find_paperforge_json(Path.cwd())
        if pf_json is not None:
            vault = pf_json.parent
        else:
            v2_vault = _find_v2_vault(Path.cwd())
            if v2_vault is None:
                result["error"] = "paperforge.json or .paperforge not found from CWD upward. Set --vault."
                json.dump(result, sys.stdout, ensure_ascii=False, indent=2)
                sys.exit(1)
            vault = v2_vault

    result["vault_root"] = str(vault)
    result["paperforge_home"] = str(pf_home)
    result["skill_dir"] = str(Path(__file__).resolve().parent.parent)
    daemon_path, daemon_version = _find_paperforge_daemon(pf_home)
    result["daemon_path"] = daemon_path
    result["daemon_version"] = daemon_version
    result["runtime_mode"] = "native_rust"

    # --- 2. Read config (optional for minimal v2 .paperforge vaults) ---
    raw_cfg: dict = {}
    if pf_json is not None:
        try:
            loaded = _read_pf_config(pf_json)
            if not isinstance(loaded, dict):
                raise ValueError("paperforge.json root must be a JSON object")
            raw_cfg = loaded
        except Exception as e:
            result["error"] = f"Cannot read paperforge.json: {e}"
            json.dump(result, sys.stdout, ensure_ascii=False, indent=2)
            sys.exit(1)

    cfg = resolve_cfg(raw_cfg, vault=vault)
    system_dir = cfg.get("system_dir", ".paperforge")
    resources_dir = cfg.get("resources_dir", "Resources")
    literature_dir = cfg.get("literature_dir", "Literature")

    # --- 3. Build paths from config ---
    pf_root = vault / system_dir if Path(system_dir).name == ".paperforge" else vault / system_dir / "PaperForge"

    paths = {
        "literature_dir": str(vault / resources_dir / literature_dir),
        "paperforge_dir": str(pf_root),
        "index_path": str(pf_root / "indexes" / "formal-library.json"),
        "ocr_dir": str(pf_root / "ocr"),
        "exports_dir": str(pf_root / "exports"),
    }
    result["paths"] = paths

    # --- 4. List domains ---
    lit_dir = Path(paths["literature_dir"])
    domains = sorted(
        [d.name for d in lit_dir.iterdir() if d.is_dir()]
    ) if lit_dir.exists() else []
    result["domains"] = domains

    # --- 5. Index summary ---
    index_path = Path(paths["index_path"])
    index_summary: dict[str, int] = {}
    if index_path.exists():
        try:
            data = json.loads(index_path.read_text(encoding="utf-8"))
            items = data.get("items", [])
            if isinstance(items, dict):
                items = items.values()
            for item in items:
                if not isinstance(item, dict):
                    continue
                d = item.get("domain", "unknown")
                index_summary[d] = index_summary.get(d, 0) + 1
        except Exception:
            pass
    result["index_summary"] = index_summary

    # --- 6. Authoritative runtime metadata (native Rust daemon only — ADR-024) ---
    result["runtime_version"] = daemon_version or None
    plugin_version = daemon_version or skill_version or "unknown"

    # --- 7. Memory layer state ---
    memory_layer = {"available": False, "paper_count": 0, "fts_search": False, "vector_search": False}
    idx_path = Path(paths["index_path"])
    dc_json = vault / ".obsidian" / "plugins" / "paperforge" / "data.json"
    if idx_path.exists():
        try:
            with open(idx_path, encoding="utf-8") as f:
                data = json.load(f)
            items = data.get("items", []) if isinstance(data, dict) else data
            memory_layer["paper_count"] = len(items)
            memory_layer["available"] = True
            memory_layer["fts_search"] = True
        except Exception:
            pass
    plugin_data = None
    if dc_json.exists():
        try:
            with open(dc_json, encoding="utf-8") as f:
                plugin_data = json.load(f)
        except Exception:
            pass
    # memory_layer.vector_search must be BACKEND truth, not the plugin
    # settings toggle (which can say enabled while the index is empty or
    # failed). It is refined below once the runtime embed status is known.
    memory_layer["vector_search"] = False
    result["memory_layer"] = memory_layer

    # --- 8. Scan methodology archive ---
    result["methodology_index"] = _scan_methodology_archive(pf_root)

    # --- 9. Capability probes ---
    rg_available = False
    try:
        rg_result = subprocess.run(
            ["rg", "--version"],
            capture_output=True, text=True, timeout=10,
            encoding="utf-8", errors="replace",
        )
        rg_available = rg_result.returncode == 0
    except Exception:
        pass

    semantic_enabled = plugin_data.get("features", {}).get("vector_db", False) if isinstance(plugin_data, dict) else False

    # semantic_ready must reflect the BACKEND truth (embed status), not the
    # plugin settings toggle — a stale "enabled" flag with an empty/failed
    # vector index is a false green that sends the agent into retrieve.
    semantic_ready = False
    if daemon_path:
        try:
            req_line = json.dumps({
                "id": 1,
                "vault": str(vault),
                "argv": ["embed", "status", "--json"],
            }) + "\n"
            st_proc = subprocess.run(
                [daemon_path, "--stdio"],
                input=req_line,
                capture_output=True,
                text=True,
                timeout=15,
                encoding="utf-8",
                errors="replace",
            )
            for line in (st_proc.stdout or "").splitlines():
                line = line.strip()
                if not line.startswith("{"):
                    continue
                frame = json.loads(line)
                if frame.get("id") == 1 and frame.get("exit_code") == 0:
                    st = json.loads(frame.get("stdout") or "{}")
                    st_data = st.get("data", {}) if isinstance(st, dict) else {}
                    semantic_ready = bool(
                        st_data.get("vector_state") == "ready"
                        and st_data.get("valid_total_chunks", 0) > 0
                    )
                    memory_layer["vector_search"] = semantic_ready
                    result["memory_layer"] = memory_layer
                    break
        except Exception:
            pass

    result["capabilities"] = {
        "rg": rg_available,
        "metadata_search": True,
        "paper_context": True,
        # Convenience projection; runtime-health is authoritative.
        "semantic_enabled": semantic_enabled,
        "semantic_ready": semantic_ready,
    }

    result["ok"] = True
    result["plugin_version"] = plugin_version
    result["skill_version"] = skill_version
    result["skill_api_version"] = skill_api_version
    json.dump(result, sys.stdout, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    main()
