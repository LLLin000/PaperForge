"""AgentInstaller — deploys paperforge skill to vault-local agent config."""

from __future__ import annotations

import shutil
from pathlib import Path

from paperforge.config import AGENT_SHARED_SKILL_DIR
from paperforge.setup import SetupStepResult


class AgentInstaller:
    """Deploy paperforge skill directory to vault-local agent skills path."""

    def __init__(self, vault: Path, agent_type: str = "opencode"):
        self.vault = vault
        self.agent_type = agent_type
        self._script_dir = Path(__file__).resolve().parent.parent

    def _get_skills_dir(self) -> Path:
        """Get the vault-local target skills directory."""
        # Agents choose their own skill target; setup uses the shared
        # cross-agent dir (they can re-deploy with `paperforge skill
        # deploy --to <dir>` for a harness-native location).
        skill_dir_name = AGENT_SHARED_SKILL_DIR
        return self.vault / skill_dir_name

    def deploy_skills(self) -> SetupStepResult:
        """Deploy paperforge skill via ``skill_deploy`` atomic staging & digest ledger."""
        source_skills = self._script_dir / "skills" / "paperforge"
        if not source_skills.exists():
            return SetupStepResult(
                step="agent_installer",
                ok=False,
                message="Skill source directory not found",
                error=f"Not found: {source_skills}",
            )

        target_dir = self._get_skills_dir() / "paperforge"
        vault_agents_md = self.vault / "AGENTS.md"
        had_agents_md = vault_agents_md.exists()

        try:
            from paperforge.services.skill_deploy import deploy_skills as _deploy_skills

            res = _deploy_skills(
                self.vault,
                agent_key=self.agent_type,
                overwrite=True,
                target_dir=AGENT_SHARED_SKILL_DIR,
            )
            # Never leak repo-local maintainer AGENTS.md into a user vault.
            if not had_agents_md and vault_agents_md.exists():
                try:
                    vault_agents_md.unlink()
                except OSError:
                    pass
            errors = list(res.get("errors") or [])
            if not res.get("skill_deployed") or errors:
                return SetupStepResult(
                    step="agent_installer",
                    ok=False,
                    message="Failed to deploy skills",
                    error="; ".join(errors) or "skill deployment returned false",
                    details={"source": str(source_skills), "target": str(target_dir)},
                )
            return SetupStepResult(
                step="agent_installer",
                ok=True,
                message=f"Deployed paperforge skill to {target_dir}",
                details={
                    "source": str(source_skills),
                    "target": str(target_dir),
                    "noop": bool(res.get("noop")),
                    "digest_tracked": True,
                },
            )
        except Exception as e:
            return SetupStepResult(
                step="agent_installer",
                ok=False,
                message="Failed to deploy skills",
                error=str(e),
            )

    def deploy_agent_config(self) -> SetupStepResult:
        """Preserve user vault AGENTS.md without leaking PaperForge's repo-local maintainer AGENTS.md."""
        target = self.vault / "AGENTS.md"
        if target.exists():
            return SetupStepResult(
                step="agent_installer",
                ok=True,
                message=f"AGENTS.md already exists, preserved at {target}",
                details={"preserved": True, "target": str(target)},
            )
        return SetupStepResult(
            step="agent_installer",
            ok=True,
            message="No user AGENTS.md to deploy (repo-local maintainer AGENTS.md is never copied into user vaults)",
            details={"skipped": True, "reason": "maintainer_agents_md_not_copied"},
        )

    def steps(self):
        """Yield one callable per deployment sub-step so the caller can
        check cancellation BETWEEN steps (RC UX Seam P0)."""
        yield self.deploy_skills
        yield self.deploy_agent_config

    def run_all(self) -> list[SetupStepResult]:
        """Run all deployment steps."""
        return [self.deploy_skills(), self.deploy_agent_config()]
