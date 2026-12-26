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
            "index_path": "D:\\...\\System\\PaperForge\\indexes\\formal-library.json",
            "ocr_dir": "D:\\...\\System\\PaperForge\\ocr",
            "exports_dir": "D:\\...\\System\\PaperForge\\exports"
        },
        "domains": ["domain1", "domain2"],
        "index_summary": {"domain1": 120, "domain2": 80},
        "python_candidate": "D:\\...\\python.exe",
        "methodology_index": [
            {"id": "parameter-window-audit", "description": "比较多个研究的参数和剂量反应"},
            ...
        ]
    }

If anything fails: ok=false, error explains why.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
from contextlib import suppress
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[4]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))


POINTER_SCHEMA_VERSION = 1

def _read_plugin_version() -> str:
    # Deployed location first: the skill runs inside the vault
    # (.opencode/skills/paperforge/scripts/), where parents[4] is the vault,
    # not the source tree. The installed package is the ground truth.
    try:
        import paperforge  # noqa: PLC0415 - import after sys.path setup

        return getattr(paperforge, "__version__", "unknown")
    except Exception:
        pass
    init_py = REPO_ROOT / "paperforge" / "__init__.py"
    if not init_py.exists():
        return "unknown"
    try:
        text = init_py.read_text(encoding="utf-8")
    except Exception:
        return "unknown"
    match = re.search(r'__version__\s*=\s*["\']([^"\']+)["\']', text)
    return match.group(1) if match else "unknown"


PLUGIN_VERSION = _read_plugin_version()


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


def _read_pf_config(pf_json: Path) -> dict:
    with open(pf_json, encoding="utf-8") as f:
        return json.load(f)


def _runtime_pointer_path(home: Path | None = None) -> Path:
    return (home or Path.home()) / ".paperforge" / "runtime" / "pointer.json"


def _read_runtime_pointer(home: Path | None = None) -> tuple[dict | None, str]:
    """Read the Python-owned runtime pointer without importing PaperForge."""
    path = _runtime_pointer_path(home)
    if not path.exists():
        return None, "missing"
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None, "invalid"
    if not isinstance(raw, dict) or raw.get("schema_version") != POINTER_SCHEMA_VERSION:
        return None, "invalid"
    for key in ("python_path", "environment_root", "paperforge_version"):
        value = raw.get(key)
        if not isinstance(value, str) or not value:
            return None, "invalid"
    if not Path(raw["python_path"]).is_absolute() or not Path(raw["environment_root"]).is_absolute():
        return None, "invalid"
    return raw, "valid"


def _verify_python(candidate: str | Path, expected_version: str | None = None) -> tuple[bool, str, str]:
    """Verify the candidate imports PaperForge in an isolated child process."""
    try:
        result = subprocess.run(
            [
                str(candidate),
                "-I",
                "-c",
                "import paperforge; print(paperforge.__version__)",
            ],
            capture_output=True,
            text=True,
            timeout=20,
            encoding="utf-8",
            errors="replace",
        )
    except Exception as exc:
        return False, "", f"{type(exc).__name__}: {exc}"
    version = result.stdout.strip()
    if result.returncode != 0 or not version:
        detail = (result.stderr or result.stdout).strip().splitlines()
        return False, version, (detail[-1] if detail else "PaperForge import failed")[:240]
    if expected_version and version != expected_version:
        return False, version, f"runtime version {version!r} != pointer {expected_version!r}"
    return True, version, ""


def _find_python_with_paperforge(
    vault: Path, pf_cfg: dict, *, home: Path | None = None
) -> tuple[str | None, bool, str, str]:
    """Find the authoritative PaperForge interpreter.

    A valid published pointer is authoritative. Legacy config/local venv
    candidates are only considered when no pointer exists; an invalid pointer
    must not silently fall back to a different runtime.
    """
    pointer, pointer_status = _read_runtime_pointer(home)
    if pointer_status == "invalid":
        return None, False, "", "managed runtime pointer is invalid"
    if pointer is not None:
        candidate = pointer["python_path"]
        verified, version, error = _verify_python(candidate, pointer["paperforge_version"])
        return candidate, verified, version, error

    candidates: list[str | Path] = []
    configured = pf_cfg.get("python_path")
    if isinstance(configured, str) and configured:
        candidates.append(configured)

    venv_names = [".venv", ".paperforge-test-venv", "venv"]
    exe_paths = ["Scripts/python.exe", "bin/python3"]
    for vn in venv_names:
        for ep in exe_paths:
            candidate = vault / vn / ep
            if candidate.exists():
                candidates.append(candidate)

    for candidate in candidates:
        verified, version, _error = _verify_python(candidate)
        if verified:
            return str(candidate), True, version, ""

    if candidates:
        return None, False, "", "configured PaperForge runtime failed verification"

    last_error = "no PaperForge interpreter found"
    for fallback in ("python", "python3"):
        verified, version, error = _verify_python(fallback)
        if verified:
            return fallback, True, version, ""
        if error:
            last_error = error
    return None, False, "", last_error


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
    "system_dir": "System",
    "resources_dir": "Resources",
    "literature_dir": "Literature",
    "control_dir": "LiteratureControl",
    "base_dir": "Bases",
}


def resolve_cfg(raw: dict) -> dict:
    """Resolve config with vault_config nested support and legacy flat keys."""
    cfg = DEFAULTS.copy()
    nested = raw.get("vault_config", {})
    if isinstance(nested, dict):
        cfg.update({k: v for k, v in nested.items() if v})
    cfg.update({k: raw[k] for k in DEFAULTS if raw.get(k)})
    return cfg


def _find_paperforge_daemon(home: Path | None = None) -> tuple[str | None, str | None]:
    """Locate the native Rust `paperforge-daemon` binary and query its version."""
    import os
    import shutil

    candidates: list[Path] = []
    env_bin = os.environ.get("PAPERFORGE_DAEMON_BIN", "").strip()
    if env_bin:
        candidates.append(Path(env_bin))
    which_bin = shutil.which("paperforge-daemon")
    if which_bin:
        candidates.append(Path(which_bin))
    bin_dir = (home or Path.home()) / ".paperforge" / "bin"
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

    # --- 1. Find vault ---
    if args.vault:
        vault = Path(args.vault).resolve()
        pf_json = vault / "paperforge.json"
        if not pf_json.exists():
            result["error"] = f"paperforge.json not found at {vault}"
            json.dump(result, sys.stdout, ensure_ascii=False, indent=2)
            sys.exit(0)
    else:
        pf_json = _find_paperforge_json(Path.cwd())
        if pf_json is None:
            result["error"] = "paperforge.json not found from CWD upward. Set --vault."
            json.dump(result, sys.stdout, ensure_ascii=False, indent=2)
            sys.exit(0)
        vault = pf_json.parent

    result["vault_root"] = str(vault)
    result["skill_dir"] = str(Path(__file__).resolve().parent.parent)
    daemon_path, daemon_version = _find_paperforge_daemon()
    result["daemon_path"] = daemon_path
    result["daemon_version"] = daemon_version
    result["runtime_mode"] = "native_rust"

    # --- 2. Read config ---
    try:
        cfg = _read_pf_config(pf_json)
    except Exception as e:
        result["error"] = f"Cannot read paperforge.json: {e}"
        json.dump(result, sys.stdout, ensure_ascii=False, indent=2)
        sys.exit(0)

    cfg = resolve_cfg(cfg)
    system_dir = cfg.get("system_dir", "System")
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
                d = item.get("domain", "unknown")
                index_summary[d] = index_summary.get(d, 0) + 1
        except Exception:
            pass
    result["index_summary"] = index_summary

    # --- 6. Find the authoritative PaperForge runtime (native Rust daemon first) ---
    if daemon_path:
        py_candidate, py_verified, runtime_version, python_error = None, False, daemon_version or "", ""
    else:
        py_candidate, py_verified, runtime_version, python_error = _find_python_with_paperforge(vault, cfg)
    if py_candidate:
        result["python_candidate"] = py_candidate
        result["python_verified"] = py_verified
    else:
        result["python_candidate"] = None
        result["python_verified"] = False
    result["runtime_version"] = daemon_version or runtime_version or None
    if python_error and not daemon_path:
        result["python_error"] = python_error

    plugin_version = daemon_version or runtime_version or PLUGIN_VERSION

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

    semantic_enabled = plugin_data.get("features", {}).get("vector_db", False) if plugin_data else False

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
    elif py_verified and py_candidate:
        try:
            st_proc = subprocess.run(
                [py_candidate, "-m", "paperforge", "--vault", str(vault),
                 "embed", "status", "--json"],
                capture_output=True, text=True, timeout=60,
                encoding="utf-8", errors="replace",
            )
            if st_proc.returncode == 0:
                st = json.loads(st_proc.stdout)
                st_data = st.get("data", {}) if isinstance(st, dict) else {}
                semantic_ready = bool(
                    st_data.get("vector_state") == "ready"
                    and st_data.get("valid_total_chunks", 0) > 0
                )
                memory_layer["vector_search"] = semantic_ready
                result["memory_layer"] = memory_layer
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
