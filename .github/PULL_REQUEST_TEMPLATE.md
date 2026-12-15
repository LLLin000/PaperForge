## Summary
<!-- Briefly describe what this PR does -->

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

## Checklist
- [ ] Fork synced with upstream master (`git merge upstream/master`)
- [ ] `ruff check && ruff format` passes
- [ ] `pytest tests/ --ignore=tests/sandbox -x` passes
- [ ] Plugin changes: `npx vitest run` in `paperforge/plugin/` passes
- [ ] Product Behavior Contract declaration filled and `python scripts/contracts_lint.py` passes
- [ ] No secrets, API keys, or `.env` files committed
