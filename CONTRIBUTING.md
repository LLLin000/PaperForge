# Contributing & Release SOP

PaperForge uses a **Zero-Python Rust Core (`crates/paperforge-daemon`, `crates/paperforge-reconstruct`) + TypeScript Obsidian Plugin (`paperforge/plugin/`) + 4 Pinned Companion Rust Binaries** architecture (ADR-024).

For active engineering decisions and real-machine checklists, see [`docs/HANDOFF.md`](docs/HANDOFF.md). For our tiered RFC-first development process, see [`docs/DEVELOPMENT-WORKFLOW.md`](docs/DEVELOPMENT-WORKFLOW.md).

---

## 1. Sync & Branch Workflow

Always branch from the latest `master`:

```bash
git fetch origin
git checkout -b feat/my-change origin/master
```

- Never commit generated build artifacts (`main.js`, `paperforge/plugin/main.js`) unless explicitly required by a release bump.
- Never commit machine-identifying paths or secrets (`python3 -I scripts/check_machine_paths.py`, `python3 -I scripts/check_no_evidence_tracking.py`).
- Keep PRs focused. Avoid editing hot serialization files (`.github/workflows/*`, `Cargo.lock`, `package-lock.json`, `tests/ipc_route_manifest.json`, `docs/ARCHITECTURE.md`) across parallel PRs at the same time.

---

## 2. Local Verification (Exact CI Parity)

Install dependencies at **both** the repository root (for ESLint / CSS / Obsidian review lints) and `paperforge/plugin/`:

```bash
npm ci
npm --prefix paperforge/plugin ci
```

Run the same verification tiers enforced by hosted CI before opening a PR:

### L0 — Static Hygiene, Contracts, Consistency & Version Sync
```bash
python3 -I scripts/preflight.py
python3 -I scripts/consistency_audit.py
python3 -I scripts/check_version_sync.py
python3 -I scripts/check_machine_paths.py
python3 -I scripts/check_no_evidence_tracking.py
python3 -I scripts/contracts_lint.py
python3 -I scripts/check_closed_loop_hygiene.py
python3 -I paperforge/skills/paperforge/scripts/pf_deep.py --help
```

### L1 — Rust Core (`paperforge-daemon` & `paperforge-reconstruct`)
```bash
cargo fmt --manifest-path crates/paperforge-reconstruct/Cargo.toml -- --check
cargo clippy --manifest-path crates/paperforge-reconstruct/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path crates/paperforge-reconstruct/Cargo.toml

cargo fmt --manifest-path crates/paperforge-daemon/Cargo.toml -- --check
cargo clippy --manifest-path crates/paperforge-daemon/Cargo.toml --all-targets
cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1
cargo build --release --manifest-path crates/paperforge-daemon/Cargo.toml
```

### L2 — Obsidian Plugin, TS AST IPC Gate & Bundle Size Logging
```bash
npm --prefix paperforge/plugin run typecheck
env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm --prefix paperforge/plugin run test
npm --prefix paperforge/plugin run build
npm --prefix paperforge/plugin run gallery
npm --prefix paperforge/plugin run bench
npm run lint && npm run lint:css && npm run lint:obsidian-review

# Verify IPC route manifest against BOTH TS AST and the compiled daemon binary:
node scripts/check_ipc_route_coverage.mjs --verify-daemon crates/paperforge-daemon/target/release/paperforge-daemon
```

> **Bundle Size Note**: Per `.github/workflows/ci.yml`, `paperforge/plugin/main.js` and `paperforge/plugin/styles.css` sizes are logged **informationally** (`Bundle sizes (informational)`) rather than gated by a hard `1500 KiB` failure cap; runtime performance budgets are strictly enforced via `npm --prefix paperforge/plugin run bench` (`PF_BENCH_STRICT=1`).

### L3 — Real-Chromium UI Chaos (When Touching UI / CSS / Views)
```bash
python3 scripts/dev/run_all_ui_chaos.py
```

### L4 / L4b — Real-Binary & Zero-Mock Production Client E2E (Mandatory in 3-OS CI)
```bash
node scripts/ci_install_companions.mjs --home /tmp/pf-companions
python3 scripts/ci_real_e2e.py \
  --daemon crates/paperforge-daemon/target/release/paperforge-daemon \
  --companions-home /tmp/pf-companions
PF_REQUIRE_REAL_CLIENT_E2E=1 PF_COMPANIONS_HOME=/tmp/pf-companions \
  npx --prefix paperforge/plugin vitest run --root paperforge/plugin tests/client/real-client-e2e.test.ts
```

---

## 3. Release & Version-Bump SOP (Rust Daemon + Obsidian Plugin)

1. **Patch-Only Default Versioning (`X.Y.Z → X.Y.(Z+1)`)**: Only bump the patch number (`Z + 1`) unless explicitly instructed to cut a minor or major release.
2. **Version SSOT (`paperforge/plugin/manifest.json`)**: Use `python3 -I scripts/bump.py <X.Y.Z>` to synchronize all canonical version manifests:
   - `paperforge/plugin/manifest.json` (SSOT) & root `manifest.json`
   - `paperforge/plugin/versions.json` & root `versions.json`
   - `paperforge/plugin/package.json` (`version` & `minEngineVersion` when protocol changes) & root `package.json`
   - `crates/paperforge-daemon/Cargo.toml`
   Verify with `python3 -I scripts/check_version_sync.py`.
3. **Companion Pins**: When upgrading any companion repo (`PaperForge-ocr`, `PaperForge-trans`, `paperforge-fetch`, `PaperForge-embed`), ensure the companion GitHub Release (`checksums.txt` included) is published first, then update pinned tags in `paperforge/plugin/src/services/companion-bins.ts`, `AGENTS.md`, and `docs/HANDOFF.md`.
4. **Release Notes & Channels**:
   - Update `CHANGELOG.md` and `paperforge/plugin/src/release-notes.json` for user-visible changes.
   - For rapid real-machine testing without moving Stable `Latest`, trigger `.github/workflows/fast-prerelease.yml` (`X.Y.Z-beta.N`).
   - For a Stable Release, merge to `master` after `All Checks Passed` is green and push the annotated tag `X.Y.Z` (`.github/workflows/publish.yml` builds 6-target `paperforge-daemon` binaries, Obsidian plugin assets, `paperforge-skills-<tag>.tar.gz`, and fail-closed `checksums.txt`).

---

## 4. Protected Gates & Code Owners

Any PR modifying CI workflows, gate scripts, `tests/ipc_route_manifest.json`, `contracts/`, dependency lockfiles, or binary SHA-256 verification (`native-daemon.ts`, `companion-bins.ts`) automatically requests review via [`.github/CODEOWNERS`](.github/CODEOWNERS).

All PRs targeting `master` must pass `All Checks Passed` (L0–L5 across Ubuntu/Windows/macOS + real Obsidian Desktop Electron E2E) and `Contract declaration & ratchet transition` before merging.
