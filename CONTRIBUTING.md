# Contributing to PaperForge

PaperForge uses a **Zero-Python Rust Core (`crates/paperforge-daemon`, `crates/paperforge-reconstruct`) + TypeScript Obsidian Plugin (`paperforge/plugin/`)** architecture.

## 1. Sync & Branch Workflow

Always branch from the latest `master`:

```bash
git fetch origin
git checkout -b feat/my-change origin/master
```

- Never commit generated build artifacts (`main.js`, `paperforge/plugin/main.js`) unless explicitly required by a release bump.
- Keep PRs focused. Avoid editing hot serialization files (`.github/workflows/*`, `Cargo.lock`, `package-lock.json`, `tests/ipc_route_manifest.json`, `docs/ARCHITECTURE.md`) across parallel PRs at the same time.

## 2. Local Verification (Exact CI Parity)

Run the same commands hosted CI enforces before opening a PR:

### L0 — Static Hygiene, Contracts & Consistency
```bash
python3 scripts/preflight.py
python3 scripts/consistency_audit.py
```

### L1 — Rust Core (`paperforge-daemon` & `paperforge-reconstruct`)
```bash
(cd crates/paperforge-reconstruct && cargo fmt -- --check && cargo clippy --all-targets -- -D warnings && cargo test)
(cd crates/paperforge-daemon && cargo clippy --all-targets && cargo test -- --test-threads=1 && cargo build --release)
```

### L2 — Obsidian Plugin, TS AST IPC Gate & Bundle Budgets
```bash
(cd paperforge/plugin && npm ci && npm run typecheck && npx vitest run && npm run build)
node scripts/check_ipc_route_coverage.mjs --verify-daemon crates/paperforge-daemon/target/release/paperforge-daemon
```
Hard bundle size budgets enforced by CI:
- `paperforge/plugin/main.js < 1500 KiB`
- `paperforge/plugin/styles.css < 650 KiB`

### L4 / L4b — Real-Binary & Zero-Mock Production Client E2E (Optional Locally, Mandatory in 3-OS CI)
```bash
node scripts/ci_install_companions.mjs --home /tmp/pf-companions
python3 scripts/ci_real_e2e.py \
  --daemon crates/paperforge-daemon/target/release/paperforge-daemon \
  --companions-home /tmp/pf-companions
PF_REQUIRE_REAL_CLIENT_E2E=1 PF_COMPANIONS_HOME=/tmp/pf-companions \
  npx --prefix paperforge/plugin vitest run --root paperforge/plugin tests/client/real-client-e2e.test.ts
```

## 3. Protected Gates & Code Owners

Any PR modifying CI workflows, gate scripts, `tests/ipc_route_manifest.json`, `contracts/`, dependency lockfiles, or binary SHA-256 verification (`native-daemon.ts`, `companion-bins.ts`) automatically requests review via [`.github/CODEOWNERS`](.github/CODEOWNERS).

All PRs targeting `master` must pass `All Checks Passed` (L0–L5 across Ubuntu/Windows/macOS + real official Obsidian Desktop Electron E2E) and `Contract declaration & ratchet transition` before merging.
