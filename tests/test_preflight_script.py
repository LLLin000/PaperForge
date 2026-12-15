from __future__ import annotations

from scripts import preflight


def test_build_gates_covers_fast_and_full_modes() -> None:
    fast_names = [g.name for g in preflight.build_gates(full=False)]
    assert fast_names == [
        "backend_audit",
        "module_graph",
        "version_sync",
        "contracts_lint",
        "ci_meta_tests",
        "audit_contract",
        "eslint",
        "css_lint",
        "obsidian_review",
    ]
    full_names = [g.name for g in preflight.build_gates(full=True)]
    assert full_names[: len(fast_names)] == fast_names
    assert full_names[len(fast_names) :] == ["rust_tests", "plugin_typecheck", "plugin_vitest"]
