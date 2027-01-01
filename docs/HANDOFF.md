# PaperForge Development Handoff & Decision Log (SSOT)

> **Purpose**: Single source of truth for maintainers and AI coding agents picking up `LLLin000/PaperForge` in either a cloud runner or a local Windows/macOS/Linux workstation. Consolidates the canonical **Decision Log (`D-1`–`D-10`)**, live `v2.1.14` repository & companion status, full-stack verification gates, and the remaining real-machine verification checklist.
>
> **Last updated**: 2026-12-30 · **Current Version**: `2.1.14` (`master` development trunk; GitHub Stable `Latest` remains `2.1.11`, latest prerelease `2.1.14-beta.9`)

---

## 1. Repository & Companion Ecosystem Snapshot

### 1.1 Main Repository (`LLLin000/PaperForge`)
- **Branch state**: `fix/v2.1.14-real-machine-ux-polish` merged into `master` (`PR #520`).
  ```bash
  git fetch origin
  git checkout master
  git pull --ff-only origin master
  ```
- **Architecture (ADR-024)**: 100% **Zero-Python Rust Core** (`crates/paperforge-daemon/`, `crates/paperforge-reconstruct/`) + Obsidian TypeScript Plugin (`paperforge/plugin/`) + 4 SHA-256-verified companion Rust binaries (`~/.paperforge/bin/`) + zero-dependency stdlib skills (`paperforge/skills/`).
- **Release channel guard**: GitHub Releases Stable `Latest` stays pinned to `2.1.11` until real-machine acceptance passes. Use Fast Prerelease (`2.1.14-beta.x`) or local hot-copy for testing; **do not push a `2.1.14` stable tag before real-machine sign-off**.
- **Version SSOT**: `paperforge/plugin/manifest.json` (`2.1.14`), verified by `python -I scripts/check_version_sync.py` across root `manifest.json`, `versions.json`, `paperforge/plugin/versions.json`, `crates/paperforge-daemon/Cargo.toml`, `paperforge/plugin/package.json`, and root `package.json`.

### 1.2 Companion Repositories (Zero-Python Rust Binaries)

| Repository | Pinned Version | Core Capabilities & Recent Fixes |
| :--- | :---: | :--- |
| **`LLLin000/PaperForge-ocr`** | **`v0.2.2`** | Pure Rust `paperforge-ocr-rs` (all legacy Python removed); bundled arbiter weights, retired `geom_only`, fixed IMRaD & `seam1_role`, R0–R4 parity-verified (`1.7×–2.75×` faster, `20/20` byte-deterministic) |
| **`LLLin000/PaperForge-trans`** | **`v0.4.4`** | Pure Rust `paperforge-trans`; reuses sibling `paperforge-ocr-rs`, hardened 2-column & page-1 layout, disjoint math/citation placeholders, Ollama `think: false` |
| **`LLLin000/paperforge-fetch`** | **`v0.1.7`** | Pure Rust `paperforge-fetch`; **7 default search/OA/TDM sources + optional SemanticScholar** (`7+1`), JATS title parsing, citation/type disambiguation, Zotero auto-collection filing, WebVPN Chrome unlock & honest 429/miss diagnostics |
| **`LLLin000/PaperForge-embed`** | **`v0.2.0`** | Pure Rust `paperforge-embed`; unified `--model-dir`, lazy Model2Vec loading (`potion-multilingual-128M`), persistent `--stdio serve` warm bridge |
| **`LLLin000/PaperForge-sdk`** | **`v0.3.1`** | Shared Rust SDK (`paperforge-sdk`, `paperforge-ground`, `paperforge-zotero`, `paperforge-formats`) |

---

## 2. Complete Decision Log (`D-1`–`D-10`, Non-Negotiable Invariants)

> **Guardrail for Agents & Maintainers**: Every item below reflects an explicit product/architectural decision made with the project owner. Do **not** revert or "simplify away" these invariants without explicit user confirmation.

| # | Decision | Rationale & Non-Negotiable Invariant |
| :-: | :--- | :--- |
| **D-1** | **Unified `paperforge.db` for Literature Organization (No Dual SQLite)** | `org_folders` and `org_memberships` live directly inside `paperforge.db` (Schema v7, preserved across shadow rebuilds). Avoids dual-DB split-brain and frontmatter write races, runs in `<0.5ms` ACID transactions, never touches `vec_*`/`body_units`/`object_units`/`build_state` (**0 vector rebuilds on folder moves**), and mirrors atomically to `.paperforge/config/org-snapshot.json` for lossless recovery across `memory build` shadow-DB swaps. |
| **D-2** | **Selective Read-Only Frontmatter Projection (`projects: [...]`)** | Rust daemon (`org_ops.rs`) is the sole atomic writer projecting `projects: [...]` onto **only affected `.md` notes** (untouched notes have 0 writes; 100% of user YAML/body/line-endings preserved). Zotero `collection_tags` stays a strictly read-only upstream mirror. |
| **D-3** | **No Auto-Projection of Research Memory into User `.md` Notes** | User `.md` notes stay clean and human-sovereign. Do **not** auto-write `<!-- paperforge:memory -->` blocks into Literature Notes unless the user explicitly invokes an export/insert action. Support clickable `[[Key]]` / `[[Key\|Alias]]` wikilinks inside Companion Memory & Annotations instead. |
| **D-4** | **Hybrid Native Obsidian UI (Keep High-Value Custom Controls)** | Build on native Obsidian surfaces (`registerBasesView`, `.base`, Properties, `Menu`, `hover-link`, `pf-theme-obsidian` host `--interactive-accent`), while **keeping superior custom research controls**: recessed `[表格 \| 卡片]` toggle, collapsible `224px` Organizer Tree (`我的课题` + `Zotero 集合 [只读]` + smart views + `pf-inbox` FSM), Bottom Floating Selection Dock (`[移入课题 ▾]`, `[导出 ▾]`, `[建立索引]` backed by native Rust `ocr --dry-run` / `ocr`, `补抓缺失 PDF`), 38×38 Floating Action Orb, and Screening-Grade SidePeek. |
| **D-5** | **AsterLab C1 Calm Aesthetic & L3 Zero-Jargon Copy** | `pf-theme-asterlab` uses 90/10 Monochrome Graphite (`#18181b`/`#f4f4f5`) + Instrument Amber (`#c87010`/`#f0a52b`) — no decorative violet on static KPIs/badges. Primary headers show 0 internal telemetry (`Rust 内核`/`SQLite`/`daemon`/`MCP` tucked under Tab 6 `存储与维护 → 高级与开发者选项`). Enforce `>= 12px` CJK floor, `HoverEndSlot` zero-reflow actions, Zero-Idle Orb, Darkroom `#0b0c0e` Lightbox, Dark-mode figure dimming (`opacity: 0.86`), persistent undo toasts (`ToastQueue`), and single global `LayerStack` LIFO Escape. |
| **D-6** | **Zero-Python Rust Native Sync + Day-1 Local ONNX Embedding** | Canonical note path is `<lit_dir>/<domain>/<KEY> - <slug>/<KEY>.md`; external OS `pdf_path` never uses `[[...]]`; YAML omits duplicate `abstract:` (kept in note body + SQLite); Rust `sync` immediately populates `papers` + `paper_fts` AND fail-soft runs local ONNX (`potion-multilingual-128M` via `paperforge-embed`) `:meta_abstract` embedding when installed (auto-upgraded to fulltext chunks post-OCR), paired with Title+Abstract TF-IDF `related` scoring in Rust `paperforge-daemon`. |
| **D-7** | **EasyScholar `.cc` + 4-Layer Anti-IP-Ban Protection** | Always target `www.easyscholar.cc` (never dead `.cn`). Keep all 4 anti-ban layers intact in Rust `paperforge-daemon`: 7-day SQLite negative cache (`easyscholar_miss`) + 90-day hit cache + normalized-name/ISSN dedup, `0.35s` politeness interval, `25`-journal per-sync cap with multi-sync backfill, and HTTP `429`/`403`/3-error circuit breaker with `15m` cooldown. |
| **D-8** | **Zero Fake-Green States Across Probes & Settings** | Never paint green `"已就绪"` / `"已保存"` / `"校园网直连"` on blank vaults, `VALIDATION_ERROR`, HTTP 401 auth errors, non-JSON WAF responses, absent Ollama models, or expired WebVPN (`webvpn_state="unconfigured"` reports calm `"direct"`/`"oa_only"`, never false-alarm `"webvpn_expired"`). |
| **D-9** | **Patch-Only Default Release Versioning (`X.Y.Z → X.Y.(Z+1)`)** | Across `PaperForge` and all companion repos, bump **only** the patch version (`Z + 1`) unless the maintainer explicitly requests a minor or major promotion. |
| **D-10** | **Zero Machine Paths or Secrets in Tracked Files** | Never commit personal paths, local vault names, or API keys into git. Always use `<vault>`, `<workspace>/PaperForge`, `~/.paperforge/`, and verify via `python3 -I scripts/check_machine_paths.py`. |

---

## 3. Closed-Loop Governance & Wave 1–2 Delivery Summary

- **Workflow & Living Specs**:
  - Enterprise Closed-Loop Workflow: [`docs/DEVELOPMENT-WORKFLOW.md`](DEVELOPMENT-WORKFLOW.md)
  - Unified Design System & 42-Component Matrix: [`docs/DESIGN-SYSTEM.md`](DESIGN-SYSTEM.md), [`docs/DESIGN-AUDIT-MATRIX.md`](DESIGN-AUDIT-MATRIX.md)
  - Living RFCs & Cross-Cutting Contracts Hub: [`docs/rfcs/README.md`](rfcs/README.md) (5 templates, `XC-2026-001..008`, 26 atomic `FE/BE/FS` RFCs — **34/34 total**, 226/226 PBC contracts 100% covered, strictly bidirectional `related_rfcs` + `## 0. 闭环状态总览` + `6 维边缘场景与盲区审查清单` enforced by `scripts/check_closed_loop_hygiene.py`).
- **Loop 2 Deep Source-Level Closure & Verification Scoreboard (2026-12-30)**:
  - **34/34 Living RFCs** completed 6-dimension edge-case & blind-spot source audit; all **38 verified code/security/Windows/gate blind spots (5 P0 / 31 P1 / 2 P2)** fixed and regression-locked.
  - **Verified Green Gates**: Rust Daemon **`336/336`** (`cargo test -- --test-threads=1`) · Rust Reconstruct **`18/18`** · Plugin Vitest **`112 files / 1,471 passed / 0 failed`** · Static Preflight **`12/12 PASS`** · Live IPC Route Coverage **`87 CLI / 58 RPC / 2 job` (100%)** · Closed-Loop Hygiene **`templates=5/5, rfcs=34, bidirectional_links=154`**.
- **Wave 1 + Wave 2 Closure (140 Closed-Loop Gaps Resolved)**:
  - **OCR, Auto-Embed & 5-Surface Sync**: Zero silent error swallowing, 5-surface SSOT (`Hub` / `Companion` / `PDF` / `Floating Orb` / `Settings`), active queue dedup & live progress.
  - **Fetch + WebVPN Chrome Unlock**: 7+1 source fuzzy search, per-item retry, live Chrome session unlock & status auto-refresh, Zotero auto-collection filing.
  - **PDF Reader, Live Bilingual Translation & Reconstruct**: PDF.js-grade cursor-anchored wheel zoom (`25%–400%`), single-row 40px toolbar, 4-mode bilingual translation (`original` / `overlay` / `bilingual` / `side_by_side` + `Alt` peek), reflowable `reconstruct` reader.
  - **Hub & SQLite Organizer**: `[表格 | 卡片]` toggle, 2,000+ row virtual scroll stability, Obsidian checkbox shield, SQLite `org_folders` tree + `pf-inbox` state machine, Zotero WAL-safe read-only sync & EasyScholar `.cc` metrics.
  - **Settings v2.1 (6-Tab), Search, Annotations, Upgrade & MCP/IPC**: Deferred probe pool + proxy passthrough, honest probes, Windows atomic file replacement (`replaceFileAtomicWithRetry`), `AbortController`/cooperative Rust cancel, pure-Rust `reading-log` & `library.prune`, RAII `ExclusiveBarrierGuard` vault migration & rollback, 64 MiB NDJSON frame cap, **16 native MCP tools** (Claude / Codex TOML / Cursor / Windsurf), and zero-dep offline skills bundle (`ensureSkillsBundleDownloaded`).

---

## 4. Local Development Setup & Verification Commands

### Prerequisites
- **Rust stable toolchain** (`cargo`, `rustfmt`, `clippy`; set `CARGO_BUILD_JOBS=2` on constrained runners)
- **Node.js 22+ / npm** (install dependencies at **both** repo root and `paperforge/plugin/`)
- **Plain Python 3.11+** (stdlib-only for L0 static gates & `pf_deep.py`; zero `pip install -e .` or `pytest` required)
- **Playwright Chromium** (optional, for real-Chromium UI chaos & `@2x` screenshots)

### Daily Build & Verification Commands (Run from `<workspace>/PaperForge`)

```bash
# 1. Install JS dependencies (BOTH repo root for ESLint/CSS/Obsidian review AND plugin!)
npm ci
npm --prefix paperforge/plugin ci

# 2. Build Rust Daemon (Release binary for real-machine testing & --verify-daemon)
cargo build --release --manifest-path crates/paperforge-daemon/Cargo.toml

# 3. Build & test Obsidian Plugin
npm --prefix paperforge/plugin run build
npm --prefix paperforge/plugin run typecheck
npm --prefix paperforge/plugin run gallery
env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm --prefix paperforge/plugin run test
npm --prefix paperforge/plugin run bench

# 4. Run Rust Core verification
cargo fmt --manifest-path crates/paperforge-reconstruct/Cargo.toml -- --check
cargo clippy --manifest-path crates/paperforge-reconstruct/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path crates/paperforge-reconstruct/Cargo.toml

cargo fmt --manifest-path crates/paperforge-daemon/Cargo.toml -- --check
cargo clippy --manifest-path crates/paperforge-daemon/Cargo.toml --all-targets
cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1

# 5. Run L0 Static Gates, Consistency Audit & Live IPC Route Coverage
python3 -I scripts/preflight.py
python3 -I scripts/consistency_audit.py
node scripts/check_ipc_route_coverage.mjs
# Verify live compiled daemon binary (pass explicit path to built binary!):
# Linux/macOS:
node scripts/check_ipc_route_coverage.mjs --verify-daemon crates/paperforge-daemon/target/release/paperforge-daemon
# Windows:
# node scripts/check_ipc_route_coverage.mjs --verify-daemon crates/paperforge-daemon/target/release/paperforge-daemon.exe

# 6. Real-Chromium UI Chaos Harnesses (when touching UI/CSS/Views)
python3 scripts/dev/run_all_ui_chaos.py
```

### Hot-Copy Into a Local Obsidian Test Vault
Copy built plugin artifacts into `<vault>/.obsidian/plugins/paperforge/`:
- `paperforge/plugin/main.js`
- `paperforge/plugin/styles.css`
- `paperforge/plugin/manifest.json`

If you also modified `crates/paperforge-daemon/`, place `crates/paperforge-daemon/target/release/paperforge-daemon(.exe)` into `~/.paperforge/bin/` (or set `PAPERFORGE_DAEMON_BIN`) and reload the plugin in Obsidian.

### Fast Prerelease (~60s Beta Package Without Touching Stable `2.1.11`)
Trigger `.github/workflows/fast-prerelease.yml` via GitHub Actions to cut `2.1.14-beta.x` for BRAT / real-machine verification.

### Runtime & Cache Paths (Generic)
- Companion binaries (`paperforge-daemon`, `paperforge-ocr-rs`, `paperforge-embed`, `paperforge-trans`, `paperforge-fetch`): `~/.paperforge/bin/`
- Local ONNX models (`potion-multilingual-128M`, reranker): `~/.paperforge/models/`
- Vault-local engine storage: `<vault>/.paperforge/{config,exports,indexes,logs,ocr,trash}/`
- Organizer recovery mirror: `<vault>/.paperforge/config/org-snapshot.json`
- Unified SQLite SSOT: `<vault>/.paperforge/indexes/paperforge.db`

---

## 5. Real-Machine Acceptance Checklist (Remaining Gate Before `shipped` & Stable `2.1.14`)

Verify the following on physical **Windows 11 / Obsidian Desktop Electron / Campus WebVPN** before promoting RFCs from `verifying` to `shipped` and tagging stable `2.1.14`:

1. **Windows 11 + Obsidian Electron Core Interactions**
   - [ ] **PDF / Live Translation / Reconstruct Reader**: `Ctrl+Wheel` cursor-anchored zoom (`25%–400%`), side-by-side zoom/scroll sync, `Alt` original peek, reconstruct EN/ZH purity, annotation highlight/persistent undo toast & `LayerStack` Esc focus return.
   - [ ] **PaperForge Hub & Organizer Tree**: 2,000+ paper virtual scroll without jump-to-top, drag-drop into `我的课题`, `pf-inbox` status tinting, and lock-free read-only Zotero sync while Zotero WAL is actively writing.
   - [ ] **OCR → Auto-Embed 5-Surface Live Sync**: Single/batch OCR advances the Floating Orb halo ring in real time, triggers automatic vector indexing on completion, and converges status immediately across Hub, Companion, PDF Reader, Orb, and Settings.
   - [ ] **CJK IME Composition Safety**: Spotlight quick search, `[@` citation autocomplete, and Living Memory editing with Pinyin IME — `Enter`/`Esc`/`Tab` during composition never misfire submit/close.
2. **Windows File Locks, Credentials & Upgrade Safety**
   - [ ] **Windows Credential Manager**: API keys survive plugin reloads/updates; probes show honest readiness with zero fake-green states.
   - [ ] **Companion Hot-Replace**: Updating `paperforge-daemon.exe` / `paperforge-embed.exe` while active succeeds cleanly via `replaceFileAtomicWithRetry`.
   - [ ] **Legacy Vault Migration & Heavy Finalizer**: Real v1.5 `System/PaperForge` vault (or `>2000` cached files) under Windows Defender real-time scan completes `defer-heavy-dirs` → `finalize_on_parent_exit` (relaunching Obsidian even on injected failure) and supports lossless one-click rollback.
   - [ ] **Zero-Orphan Exit**: Force-killing Obsidian (Task Manager End Task / `SIGKILL`) exits `paperforge-daemon` and all companion child processes (`ocr`/`trans`/`fetch`/`embed`) within 3 seconds.
3. **Real Campus WebVPN & External AI Hosts**
   - [ ] **WebVPN + Chrome Unlock**: Live campus/remote WebVPN login, Chrome popup unlock, automatic status refresh, 7+1 source fuzzy search, and batch fetch into Zotero + Obsidian project filing.
   - [ ] **4 MCP Hosts & Zero-Dep Skills**: Verify `ensureSkillsBundleDownloaded` on a machine without repo source, plus live MCP handshake and tool execution in Claude Code, Codex (TOML), Cursor, and Windsurf.

---

## 6. Copy-Paste Relay Prompt for a Fresh Local Agent Session

> I am resuming local development on `PaperForge` (`master`, `v2.1.14`). Please read `docs/HANDOFF.md`, `AGENTS.md`, and `docs/rfcs/README.md`. Follow Section 5 of `docs/HANDOFF.md` for Windows/Electron real-machine verification and bug fixes; keep corresponding `docs/rfcs/*.md` synchronized and pass `python3 -I scripts/preflight.py` and `python3 -I scripts/consistency_audit.py` before committing.
