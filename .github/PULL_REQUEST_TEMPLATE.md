## Summary
<!-- Briefly describe what this PR changes and why -->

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

## Verification Checklist (CI Parity)
- [ ] Branch rebased/synced with latest `master`
- [ ] Rust changes: `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` and `cargo clippy --all-targets` pass
- [ ] Plugin changes: `npm run typecheck`, `npx vitest run`, and `npm run build` in `paperforge/plugin/` pass (`main.js < 1500 KiB`, `styles.css < 650 KiB`)
- [ ] IPC routes: `node scripts/check_ipc_route_coverage.mjs` passes (new routes registered in `tests/ipc_route_manifest.json`)
- [ ] Preflight & contracts: `python3 scripts/preflight.py` and `python3 scripts/consistency_audit.py` pass
- [ ] Product Behavior Contract declaration filled above
- [ ] No secrets, API keys, machine paths, or `.env` files committed
