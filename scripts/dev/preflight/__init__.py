"""PaperForge local 4-golden-vault preflight QA package."""

from .golden_vaults import (
    GOLDEN_ROOT,
    REPO_ROOT,
    VAULT_SPECS,
    build_shadow_vault,
    compute_dir_manifest_sha,
    ensure_golden_vaults,
)
from .sandbox import (
    LocalMockServer,
    ObsidianSession,
    VaultSandbox,
    list_obsidian_pids,
)

__all__ = [
    "GOLDEN_ROOT",
    "REPO_ROOT",
    "VAULT_SPECS",
    "LocalMockServer",
    "ObsidianSession",
    "VaultSandbox",
    "build_shadow_vault",
    "compute_dir_manifest_sha",
    "ensure_golden_vaults",
    "list_obsidian_pids",
]
