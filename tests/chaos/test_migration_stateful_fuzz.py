"""Release / Weekly 3-OS Stateful Migration Chaos Fuzzer (L6)."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from paperforge.services.vault_upgrade import execute_vault_upgrade, heal_vault_progressive
from tests.conftest import canonical_test_config
from tests.migration_fuzz_harness import (
    run_stateful_migration_fuzz_session,
    seed_rich_paperforge_db,
)

pytestmark = pytest.mark.chaos
REPO_ROOT = Path(__file__).resolve().parents[2]


def test_stateful_migration_chaos_fuzzer(tmp_path: Path) -> None:
    """Drive N chaotic multi-step user journeys (override via PF_FUZZ_SEED / PF_FUZZ_SEEDS)."""
    single_seed = os.environ.get("PF_FUZZ_SEED", "").strip()
    steps = int(os.environ.get("PF_FUZZ_STEPS", "14"))
    if single_seed:
        seeds = [int(single_seed)]
    else:
        count = int(os.environ.get("PF_FUZZ_SEEDS", "20"))
        seeds = [1000 + i for i in range(count)]

    for seed in seeds:
        run_stateful_migration_fuzz_session(tmp_path, seed=seed, steps=steps)


def test_real_subprocess_killed_mid_heal_recovers_cleanly(tmp_path: Path) -> None:
    """Pull-the-plug drill: spawn real child process upgrading/healing, kill or interrupt, then recover."""
    vault = tmp_path / "pull_the_plug_proc"
    (vault / "System" / "PaperForge" / "indexes").mkdir(parents=True)
    seed_rich_paperforge_db(vault / "System" / "PaperForge" / "indexes" / "paperforge.db", paper_count=2)
    ws = vault / "Resources" / "Literature" / "BoneRegen" / "ZOTKEY01 - Cartilage Hydrogel Scaffolds"
    ws.mkdir(parents=True)
    note = ws / "ZOTKEY01.md"
    note.write_text("---\n---\n\n# Pull the plug preserve\n", encoding="utf-8")
    canonical_test_config(vault, system_dir="System", zotero_source_mode="bbt")

    # Simulate abrupt termination partway through an in-progress child run
    child_script = (
        "from pathlib import Path; import os, paperforge.services.storage_migration as sm; "
        "from paperforge.services.vault_upgrade import execute_vault_upgrade; "
        "real_mv = sm._move_tree_entries; "
        "sm._move_tree_entries = lambda *a, **kw: (real_mv(*a, **kw), os._exit(137))[0]; "
        f"execute_vault_upgrade(Path({str(vault)!r}), dry_run=False, fast_cutover=True)"
    )
    proc = subprocess.Popen(
        [sys.executable, "-c", child_script],
        cwd=str(REPO_ROOT),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    rc = proc.wait(timeout=30)
    assert rc != 0

    # A fresh recovery attempt must converge cleanly and never corrupt DB or lose user notes
    res = execute_vault_upgrade(vault, dry_run=False, fast_cutover=True)
    assert res["applied"] is True and res["errors"] == []
    assert not (vault / ".paperforge" / "indexes" / "indexes").exists()
    from paperforge.services.upgrade_reconcile import CURRENT_RECONCILE_EPOCH
    from paperforge.services.vault_engine import read_vault_manifest

    heal = heal_vault_progressive(vault)
    assert heal["reconcile_epoch"]["reconcile_epoch"] == CURRENT_RECONCILE_EPOCH
    assert (read_vault_manifest(vault) or {}).get("heal_pending") is False
    assert "# Pull the plug preserve" in note.read_text(encoding="utf-8")
    journal = json.loads((vault / ".paperforge" / ".migration-journal.json").read_text(encoding="utf-8"))
    assert journal["state"] == "completed"
