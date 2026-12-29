## Summary
<!-- Briefly describe what this PR changes and why -->

## Closed-Loop Spec / Requirement Document
<!-- See docs/DEVELOPMENT-WORKFLOW.md & docs/specs/README.md -->
<!-- T2/T3: link docs/specs/PF-YYYYMMDD-<slug>.md (must have Outer/Middle/Inner loops synced) -->
<!-- T1: link hotfix card or original feature spec Revision; T0: write `T0 (no spec required)` -->
- Tier: `T0 | T1 | T2 (FE/BE) | T3 (FS)`
- Spec / Revision link:

## Product Behavior Contracts
<!-- See docs/PRODUCT-BEHAVIOR-CONTRACT.md. Map changed behavior to stable IDs. -->
<!-- Pure docs/non-behavioral changes: write `Direct: none` and explain in Not applicable / Exceptions. -->
<!-- Ratchet downgrade/deprecation exceptions: `- ID: reason` under Not applicable / Exceptions. -->

Direct:
- ID:

Related:
- ID:

Evidence:
- Command / test / artifact:
- Result:

Not applicable / Exceptions:
- Reason:

## Verification Checklist (CI Parity & Closed-Loop Gates)
- [ ] Branch rebased/synced with latest target branch
- [ ] Living Spec updated in real time (Middle Loop source anchors + Inner Loop evidence, 0 drift)
- [ ] Horizontal sibling sweep completed (all sibling components/routes using the same pattern checked)
- [ ] Rust changes: `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` and `cargo clippy --all-targets` pass
- [ ] Plugin changes: `npm run typecheck`, `npx vitest run`, and `npm run build` in `paperforge/plugin/` pass
- [ ] UI/CSS/Reader changes: `python3 scripts/dev/run_all_ui_chaos.py` + real Chromium multi-width Light/Dark pixel inspection passed
- [ ] IPC routes: `node scripts/check_ipc_route_coverage.mjs` passes (new routes registered in `tests/ipc_route_manifest.json`)
- [ ] Preflight & closed-loop hygiene: `python3 -I scripts/preflight.py` (includes `check_closed_loop_hygiene.py`) and `python3 -I scripts/consistency_audit.py` pass
- [ ] Product Behavior Contract declaration filled above
- [ ] No secrets, API keys, machine paths, or `.env` files committed
