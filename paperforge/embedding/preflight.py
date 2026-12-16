from __future__ import annotations

import os
from pathlib import Path


def _preflight_check(vault: Path, settings: dict | None = None) -> dict:
    """Check prerequisites for embed build. Returns {ok: bool, error: str, fix: str}."""
    from paperforge.embedding._config import get_provider_type
    from paperforge.embedding.providers import check_embedding_provider_prereqs

    # 1. Provider transport dependency (openai_sdk / requests / onnx_local)
    prereq = check_embedding_provider_prereqs(vault)
    if not prereq.get("ok"):
        return prereq

    # 2. Local provider requires zero API key; verify model artifacts instead.
    if get_provider_type(vault).strip().lower() == "onnx_local":
        from paperforge.embedding.local_model_manager import get_active_local_model_status

        st = get_active_local_model_status(vault)
        if st["status"] != "ready":
            detail = st.get("error") or f"status={st['status']}"
            return {
                "ok": False,
                "error": f"Local ONNX embedding model is not ready ({detail})",
                "fix": "Run `paperforge embed-model install` or wait for background download in Settings.",
            }
    else:
        # 3. API key (#173/C1: credential authority; the preflight consumes the
        #    STATUS read model so backend faults are distinguishable from a
        #    genuinely missing credential). Local loopback endpoints (e.g.
        #    Ollama on 127.0.0.1/localhost) do not require a cloud API key.
        from paperforge.embedding._config import (
            get_effective_api_base_url,
            is_local_keyless_endpoint,
        )

        try:
            _base = get_effective_api_base_url(vault)
        except Exception:  # noqa: BLE001
            _base = ""
        if not is_local_keyless_endpoint(_base):
            from paperforge.credentials import CredentialKey, status as credential_status

            cred_state = credential_status(CredentialKey("embedding")).state
            if cred_state == "missing":
                return {
                    "ok": False,
                    "error": "API key not configured",
                    "fix": "Run `paperforge auth set embedding --stdin` or supply PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT",
                }
            if cred_state != "available":
                return {
                    "ok": False,
                    "error": f"Embedding credential unavailable ({cred_state})",
                    "fix": "Run `paperforge auth status embedding` for remediation",
                }
        # #173 review: preflight stays a pure presence/status read model — the
        # secret value is never retrieved here; handlers resolve it.

    # 4. OCR done papers
    from paperforge.config import paperforge_paths

    idx_path = paperforge_paths(vault).get("index")
    if idx_path and idx_path.exists():
        import json
        data = json.loads(idx_path.read_text(encoding="utf-8"))
        items = data.get("items", []) if isinstance(data, dict) else data
        done = sum(1 for i in (items or []) if i.get("ocr_status") == "done")
        if done == 0:
            return {
                "ok": False,
                "error": "No papers with OCR completed",
                "fix": "Run paperforge ocr first",
            }

    return {"ok": True}
