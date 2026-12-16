from __future__ import annotations

import platform
import sys
from pathlib import Path


def _runtime_identity() -> dict:
    """Which interpreter and package are actually serving this request.

    A version number cannot distinguish the worktree source from an installed
    artifact, so acceptance evidence needs the artifact path as well. Reporting
    it here also answers the support question "which runtime am I actually
    running?" without asking the user to read a traceback.
    """
    import paperforge

    return {
        "interpreter": sys.executable,
        "python_version": platform.python_version(),
        "package_path": str(Path(paperforge.__file__).resolve().parent),
        "package_version": str(getattr(paperforge, "__version__", "")),
    }


def get_runtime_health(vault: Path) -> dict:
    """Compute full runtime health for a vault. Returns layers + summary + capabilities."""
    layers = {
        "bootstrap": _check_bootstrap(vault),
        "read": _check_read(vault),
        "write": _check_write(vault),
        "index": _check_index(vault),
        "vector": _check_vector(vault),
    }
    summary = _derive_summary(layers)
    capabilities = _derive_capabilities(layers)
    return {
        "runtime": _runtime_identity(),
        "summary": summary,
        "layers": layers,
        "capabilities": capabilities,
    }


def _layer(status: str, evidence: list, next_action: str = "", repair_command: str = "") -> dict:
    return {
        "status": status,
        "evidence": evidence,
        "next_action": next_action,
        "repair_command": repair_command,
    }


def _check_bootstrap(vault: Path) -> dict:
    pf_json = vault / "paperforge.json"
    if not pf_json.exists():
        return _layer("blocked", [f"paperforge.json not found at {vault}"],
                      "Run paperforge setup to initialize vault",
                      "paperforge setup --modular")
    try:
        import json
        cfg = json.loads(pf_json.read_text(encoding="utf-8"))
    except Exception as e:
        return _layer("blocked", [f"Cannot read paperforge.json: {e}"],
                      "Fix paperforge.json syntax",
                      "paperforge doctor")
    from paperforge.config import resolve_paperforge_dir

    system_dir = cfg.get("vault_config", {}).get("system_dir") or cfg.get("system_dir", "System")
    pf_root = resolve_paperforge_dir(vault, str(system_dir))
    if not pf_root.exists():
        return _layer("degraded", [f"PaperForge directory not found at {pf_root}"],
                      "Run setup to create directory structure",
                      "paperforge doctor")
    return _layer("ok", [f"paperforge.json ok at {pf_json}"])


def _check_read(vault: Path) -> dict:
    from paperforge.config import fallback_paperforge_dir, paperforge_paths
    from paperforge.memory.db import get_memory_db_path

    paths = paperforge_paths(vault)
    index_path = paths.get("index")
    if index_path and not Path(index_path).exists():
        return _layer("degraded", ["Canonical index not found"],
                      "Run paperforge sync --rebuild-index",
                      "paperforge sync --rebuild-index")

    db_path = get_memory_db_path(vault)
    if not db_path.exists():
        return _layer("degraded", ["Memory DB not found, can be rebuilt"],
                      "Run paperforge memory build",
                      "paperforge memory build")

    logs_dir = paths.get("paperforge", fallback_paperforge_dir(vault)) / "logs"
    if not logs_dir.exists():
        return _layer("degraded", ["JSONL logs directory missing"],
                      "Create logs directory or run sync",
                      "mkdir -p \"$logs_dir\"")

    return _layer("ok", ["Canonical index found", "Memory DB exists", "JSONL logs dir found"])


def _check_write(vault: Path) -> dict:
    from paperforge.config import fallback_paperforge_dir, paperforge_paths
    paths = paperforge_paths(vault)
    pf_root = paths.get("paperforge", fallback_paperforge_dir(vault))
    logs_dir = pf_root / "logs"
    evidence = []
    try:
        # #221: the probe must not create the directory it is inspecting — that
        # made this health check a durable writer in the canonical tree, and it
        # also masked the read-layer finding for the same directory.
        from paperforge.worker.fs_probe import probe_writable

        if probe_writable(logs_dir):
            evidence.append("JSONL logs dir writable")
        else:
            return _layer(
                "blocked",
                ["JSONL logs dir missing or not writable"],
                "Run sync to create the logs directory",
                "paperforge sync",
            )
    except Exception as e:
        return _layer("blocked", [f"JSONL logs dir not writable: {e}"],
                      "Check filesystem permissions", "")
    return _layer("ok", evidence)


def _check_index(vault: Path) -> dict:
    from paperforge.memory.db import get_memory_db_path, open_live_reader
    db_path = get_memory_db_path(vault)
    if not db_path.exists():
        return _layer("blocked", ["Memory DB not found"],
                      "Run paperforge memory build",
                      "paperforge memory build")
    try:
        with open_live_reader(vault, db_path) as conn:
            version = conn.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
        if version:
            return _layer("ok", [f"Schema version: {version['value']}"])
        return _layer("degraded", ["Schema version unknown"],
                      "Rebuild memory DB", "paperforge memory build")
    except Exception as e:
        return _layer("blocked", [f"DB query failed: {e}"],
                      "Rebuild memory DB",
                      "paperforge memory build")


def _check_vector(vault: Path) -> dict:
    settings_path = vault / ".obsidian" / "plugins" / "paperforge" / "data.json"
    vector_enabled = False
    if settings_path.exists():
        try:
            import json

            data = json.loads(settings_path.read_text(encoding="utf-8"))
            vector_enabled = bool(data.get("features", {}).get("vector_db", False))
        except Exception as exc:  # noqa: BLE001 — health must return a layer result
            return {**_layer(
                "degraded",
                [f"Vector settings unreadable: {type(exc).__name__}: {exc}"],
                "Fix the PaperForge plugin settings",
                "paperforge doctor",
            ), "enabled": False}

    if not vector_enabled:
        # Healthy optional-disabled: the toggle is off, so no retrieval
        # capability is claimed. `enabled` is the explicit boolean fact;
        # consumers must not parse evidence strings to recover it.
        return {**_layer("ok", ["Vector DB disabled by user"]), "enabled": False}

    try:
        # Import the actual runtime capabilities, not just their distribution
        # metadata. A partially installed package can pass find_spec() while
        # failing here (for example, an OpenAI module file missing from RECORD).
        import sqlite_vec  # noqa: F401

        provider_type = "openai_sdk"
        try:
            from paperforge.config import load_config

            cv = load_config(vault).values.get("vector_db_provider_type")
            provider_type = str(cv.value if cv is not None else "").strip().lower() or "openai_sdk"
        except Exception:  # noqa: BLE001 — fall back to default provider check
            provider_type = "openai_sdk"

        if provider_type == "onnx_local":
            from paperforge.embedding.providers import check_embedding_provider_prereqs

            prereq = check_embedding_provider_prereqs(vault)
            if not prereq.get("ok"):
                return {**_layer(
                    "degraded",
                    [f"Vector runtime unavailable: {prereq.get('error', 'local onnx prereq missing')}"],
                    str(prereq.get("fix") or "Repair vector runtime dependencies"),
                    "paperforge repair --runtime --json",
                ), "enabled": True}
        elif provider_type == "requests":
            import requests  # noqa: F401
        else:
            import openai  # noqa: F401

        merged = _check_vector_backend(vault)
        merged["enabled"] = True
        return merged
    except Exception as exc:  # noqa: BLE001 — optional capability degrades
        return {**_layer(
            "degraded",
            [f"Vector runtime unavailable: {type(exc).__name__}: {exc}"],
            "Repair vector runtime dependencies",
            "paperforge repair --runtime --json",
        ), "enabled": True}


def _check_vector_backend(vault: Path) -> dict:
    from paperforge.embedding.build_state import read_vector_build_state
    from paperforge.memory.db import ensure_vec_extension, get_memory_db_path, open_live_reader

    build_state = read_vector_build_state(vault)
    bs_status = build_state.get("status", "idle")

    if bs_status == "running":
        cur = build_state.get("current", 0)
        tot = build_state.get("total", 0)
        return _layer(
            "degraded",
            [f"Vector build in progress ({cur}/{tot})"],
            "Wait for build to complete",
            "paperforge embed status --json",
        )

    if bs_status == "failed":
        return _layer(
            "degraded",
            [f"Last build failed: {build_state.get('message', '')}"],
            "Check error and rebuild",
            "paperforge embed build --resume",
        )

    if bs_status == "completed":
        return _layer("ok", ["Vector DB ready"])

    db_path = get_memory_db_path(vault)
    if db_path.exists():
        try:
            with open_live_reader(vault, db_path) as conn:
                ensure_vec_extension(conn)
                row = conn.execute("SELECT COUNT(*) AS cnt FROM vec_body_meta LIMIT 1").fetchone()
                if row and row["cnt"] > 0:
                    return _layer("ok", ["Vector DB ready (vec0)"])
        except Exception:
            pass

    return _layer(
        "degraded",
        ["Vector DB not built yet"],
        "Run embed build",
        "paperforge embed build --resume",
    )


def _derive_summary(layers: dict) -> dict:
    bootstrap_s = layers["bootstrap"]["status"]
    read_s = layers["read"]["status"]
    write_s = layers["write"]["status"]
    index_s = layers["index"]["status"]
    vector_s = layers["vector"]["status"]

    blocked = False
    degraded = False
    reasons = []

    if bootstrap_s == "blocked":
        blocked = True
        reasons.append("Bootstrap blocked")
    if read_s == "blocked" and write_s == "blocked":
        blocked = True
        reasons.append("Read and write both blocked")
    if read_s in ("degraded", "blocked"):
        degraded = True
        reasons.append("Read layer degraded")
    if write_s in ("degraded", "blocked"):
        degraded = True
        reasons.append("Write layer degraded")
    if index_s in ("degraded", "blocked"):
        degraded = True
        reasons.append("Index layer degraded")
    if vector_s in ("degraded", "blocked"):
        degraded = True
        if vector_s == "degraded":
            reasons.append("Vector build degraded")
        else:
            reasons.append("Vector DB blocked")

    if blocked:
        status = "blocked"
    elif degraded:
        status = "degraded"
    else:
        status = "ok"
        reasons.append("All systems operational")

    vector_enabled = bool(layers["vector"].get("enabled", False))
    vector_available = vector_s == "ok" and vector_enabled
    return {
        "status": status,
        "reason": "; ".join(reasons),
        "safe_read": read_s == "ok",
        "safe_write": write_s == "ok",
        "safe_build": index_s == "ok",
        "safe_vector": vector_available,
    }


def _supports_crosslingual_retrieval() -> bool:
    try:
        from paperforge.embedding.crosslingual_bridge import (  # noqa: F401
            bridge_cache_path,
            has_cjk,
        )
    except Exception:
        return False
    return True


def _derive_capabilities(layers: dict) -> dict:
    read_ok = layers["read"]["status"] == "ok"
    write_ok = layers["write"]["status"] == "ok"
    vector_ok = layers["vector"]["status"] == "ok" and bool(layers["vector"].get("enabled", False))
    return {
        "paper_context": read_ok,
        "reading_log_write": write_ok,
        "project_log_write": write_ok,
        "fts_search": read_ok,
        "vector_retrieve": vector_ok,
        "crosslingual_retrieval": _supports_crosslingual_retrieval(),
    }
