# PaperForge Cloud Development Handoff

> **Purpose**: Zero-ambiguity engineering handoff so a maintainer or AI coding agent opening this repository in a fresh cloud environment can understand every architectural decision, verify the entire stack, and continue shipping within 5 minutes.
>
> **Last updated**: 2026-12-25 · **Base tag**: `v2.1.10` (`0822f847`) · **Next planned release**: `v2.1.11` (Zero-Python Rust Core patch cut, **not yet tagged/released**)

---

## 1. Current Git & Release Snapshot

### Main Repository (`LLLin000/PaperForge`)
- **Base commit / tag**: `0822f847` (`v2.1.10: 2-Tier PDF Tile Engine, Panel-Tracked Floating Orb & Incomplete Translation Repair (#512)`).
- **Working state**: Full **Zero-Python Rust Core Cutover (ADR-024)** on branch `feat/v2.1.11-zero-python-rust-core` — legacy 42.7K-line Python V3 OCR & `paperforge/` Python package retired in favor of native Rust `paperforge-daemon` + `paperforge-reconstruct` + pinned companion Rust binaries (`paperforge-ocr-rs v0.2.1` passing R0–R4 shadow parity `1.7x–2.75x` faster & `20/20` byte-deterministic, `paperforge-embed v0.2.0`, `paperforge-trans v0.4.3`, `paperforge-fetch v0.1.5`). All Wave 1–3 QA fixes, Unified SQLite Literature Organizer, AsterLab C1 UI overhaul, Day-1 `:meta_abstract` local ONNX embedding, TF-IDF `related`, and EasyScholar `.cc` 4-layer anti-IP-ban hardening run natively in Rust.
- **Release status**: **NOT YET RELEASED / TAGGED as `v2.1.11`** (canonical version held strictly at `2.1.10` pending final review / release cut).
- **Version SSOT & hygiene snapshot**:
  - Canonical version SSOT: `paperforge/plugin/manifest.json` (`2.1.10`), cross-checked via `python3 scripts/check_version_sync.py` against root `manifest.json`, `paperforge/plugin/versions.json`, root `versions.json`, `crates/paperforge-daemon/Cargo.toml`, `paperforge/plugin/package.json`, root `package.json`, and `paperforge/plugin/main.js` fallback strings.
  - `paperforge/plugin/main.js`: budget `< 1,500 KB` (further reduced by removing legacy Python runtime installer & bridge code).
  - `paperforge/plugin/styles.css`: budget `< 650 KB` (`0 !important`, `0 bare *`, `0 transition: all`, `0` off-tier `5/7/8/9px` radii).

### Companion Repositories (Already Pushed & Published on GitHub Releases)
| Companion Repo | Released Tag | Commit SHA | Key Delivered Fixes |
| :--- | :--- | :--- | :--- |
| **`LLLin000/PaperForge-trans`** | **`v0.4.3`** | `f143dca` (over `0a295bf8`) | Bundled `paperforge-ocr` `--cancel-stdin` deadlock fix (`3.87s` vs `>8m` hang), 2-column layout detection & collision guard, disjoint math/citation placeholders (preserving clinical cutoffs `≥3 mg/L` & `[1]`–`[9]`), Ollama native `/api/chat` `think: false` + `/think` stripping, inline LaTeX `<sub>`/`<sup>` normalization, trailing heading extension-page fix |
| **`LLLin000/paperforge-fetch`** | **`v0.1.5`** | `e8fa05d` (over `82a78ccb`) | Redact `OPENALEX_API_KEY` in `check --json`, strict DOI-prefix gating for Elsevier/Springer TDM + Springer `/openaccess/jats` fallback, terminal batch job state (`completed`) + `NOT_FOUND` invalid DOI classification, honest expired WebVPN status (never fake `campus_direct_ok`), zero CWD `./out/` side effects on read-only commands, EuropePMC recursive `<ref-list>` extraction, per-run WebVPN circuit breaker & `900s` WAF cooldown |
| **`LLLin000/PaperForge-ocr`** | **`v0.2.1`** | — | Standalone Rust OCR engine (`paperforge-ocr-rs`); passed R0–R4 shadow parity gate (`1.7x–2.75x` faster, `20/20` byte-deterministic), replacing legacy Python V3 OCR |
| **`LLLin000/PaperForge-embed`** | **`v0.2.0`** | — | Standalone `paperforge-embed` local ONNX sidecar (`potion-multilingual-128M`) |
| **`LLLin000/PaperForge-sdk`** | **`v0.3.1`** | — | Shared SDK crate (must sit as sibling `../PaperForge-sdk` when building `PaperForge-trans` locally) |

Pinned tags in `paperforge/plugin/src/services/companion-bins.ts` are updated to `paperforge-trans v0.4.3`, `paperforge-fetch v0.1.5`, `paperforge-ocr-rs v0.2.1`, and `paperforge-embed v0.2.0`.

---

## 2. Complete Decision Log (Why Things Are Designed This Way)

> **Guardrail for Cloud Agents**: Every item below reflects an explicit product/architectural decision made with the project owner. Do **not** revert or "simplify away" these invariants without explicit user confirmation.

| # | Decision | Rationale & Non-Negotiable Invariant |
| :-: | :--- | :--- |
| **D-1** | **Unified `paperforge.db` for Literature Organization (No Dual SQLite)** | `org_folders` and `org_memberships` live directly inside `paperforge.db` (Schema v7, preserved across shadow rebuilds). Avoids dual-DB split-brain and frontmatter write races, runs in `<0.5ms` ACID transactions, never touches `vec_*`/`body_units`/`object_units`/`build_state` (**0 vector rebuilds on folder moves**), and mirrors atomically to `.paperforge/config/org-snapshot.json` for lossless recovery across `memory build` shadow-DB swaps. |
| **D-2** | **Selective Read-Only Frontmatter Projection (`projects: [...]`)** | Rust daemon (`org_ops.rs`) is the sole atomic writer projecting `projects: [...]` onto **only affected `.md` notes** (untouched notes have 0 writes; 100% of user YAML/body/line-endings preserved). Zotero `collection_tags` stays strictly read-only upstream mirror. |
| **D-3** | **No Auto-Projection of Research Memory into User `.md` Notes** | User `.md` notes stay clean and human-sovereign. Do **not** auto-write `<!-- paperforge:memory -->` blocks into Literature Notes unless the user explicitly invokes an export/insert action. Support clickable `[[Key]]` / `[[Key|Alias]]` wikilinks inside Companion Memory & Annotations instead. |
| **D-4** | **Hybrid Native Obsidian UI (Keep High-Value Custom Controls)** | Build on native Obsidian surfaces (`registerBasesView`, `.base`, Properties, `Menu`, `hover-link`, `pf-theme-obsidian` host `--interactive-accent`), while **keeping superior custom research controls**: recessed `[表格 | 卡片]` toggle, collapsible `224px` Organizer Tree (`我的课题` + `Zotero 集合 [只读]` + smart views), Bottom Floating Selection Dock (`[移入课题 ▾]`, `[导出 ▾]`, `[建立索引]` backed by native Rust `ocr --dry-run` / `ocr`, `补抓缺失 PDF`), and Screening-Grade SidePeek. |
| **D-5** | **AsterLab C1 Calm Aesthetic & L3 Zero-Jargon Copy** | `pf-theme-asterlab` uses 90/10 Monochrome Graphite (`#18181b`/`#f4f4f5`) + Instrument Amber (`#c87010`/`#f0a52b`) — no decorative violet on static KPIs/badges. Primary headers show 0 internal telemetry (`Rust 内核`/`SQLite`/`daemon`/`MCP` tucked under Tab 6 `存储与维护 → 高级与开发者选项`). Enforce `>= 12px` CJK floor, `HoverEndSlot` zero-reflow actions, Zero-Idle Orb, Darkroom `#0b0c0e` Lightbox, Dark-mode figure dimming (`opacity: 0.86`), and single global `LayerStack` LIFO Escape. |
| **D-6** | **Zero-Python Rust Native Sync + Day-1 Local ONNX Embedding** | Canonical note path is `<lit_dir>/<domain>/<KEY> - <slug>/<KEY>.md`; external OS `pdf_path` never uses `[[...]]`; YAML omits duplicate `abstract:` (kept in note body + SQLite); Rust `sync` immediately populates `papers` + `paper_fts` AND fail-soft runs local ONNX (`potion-multilingual-128M` via `paperforge-embed`) `:meta_abstract` embedding when installed (auto-upgraded to fulltext chunks post-OCR), paired with Title+Abstract TF-IDF `related` scoring in Rust `paperforge-daemon`. |
| **D-7** | **EasyScholar `.cc` + 4-Layer Anti-IP-Ban Protection** | Always target `www.easyscholar.cc` (never dead `.cn`). Keep all 4 anti-ban layers intact in Rust `paperforge-daemon`: 7-day SQLite negative cache (`easyscholar_miss`) + 90-day hit cache + normalized-name/ISSN dedup, `0.35s` politeness interval, `25`-journal per-sync cap with multi-sync backfill, and HTTP `429`/`403`/3-error circuit breaker with `15m` cooldown. |
| **D-8** | **Zero Fake-Green States Across Probes & Settings** | Never paint green `"已就绪"` / `"已保存"` / `"校园网直连"` on blank vaults, `VALIDATION_ERROR`, HTTP 401 auth errors, non-JSON WAF responses, absent Ollama models, or expired WebVPN (`webvpn_state="unconfigured"` reports calm `"direct"`/`"oa_only"`, never false-alarm `"webvpn_expired"`). |
| **D-9** | **Patch-Only Default Release Versioning (`X.Y.Z → X.Y.(Z+1)`)** | Across `PaperForge` and all companion repos, bump **only** the patch version (`Z + 1`) unless the maintainer explicitly requests a minor or major promotion. |
| **D-10** | **Zero Machine Paths or Secrets in Tracked Files** | Never commit personal paths, local vault names, or API keys into git. Always use `<vault>`, `<workspace>/PaperForge`, `~/.paperforge/`, and verify via `python3 scripts/check_machine_paths.py`. |

---

## 3. Subsystem Architecture & Verification Matrix (Zero-Python — ADR-024)

| Subsystem | Key Modules & Scope | Verification Gate |
| :--- | :--- | :--- |
| **Rust Daemon (`crates/paperforge-daemon/`)** | `src/{main,kernel_router,sync_ops,journal_metrics,org_ops,index_ops,query_ops,board_ops,brief,mcp,auth_ops,tool_bridges,supervisor,ocr_upgrade_eval}.rs` — owns sync, EasyScholar `.cc` 4-layer anti-ban, Day-1 `:meta_abstract` ONNX embed, TF-IDF `related`, unified `paperforge.db`, native `ocr` (`OCR -> build_memory_db -> maybe_trigger_auto_embed`) + `ocr --dry-run`, MCP, and companion orchestration (`runtime_ops.rs` uv/Python installer & `local_query_worker` retired) | `cargo fmt --check`, `cargo clippy --all-targets`, `cargo test -- --test-threads=1`, release `--stdio` `daemon.health` smoke check, `tests/client/native-rust-daemon.test.ts` |
| **Rust Reconstruct (`crates/paperforge-reconstruct/`)** | `src/{html,loader,table,lib}.rs` — standalone JATS XML / reflowable bilingual HTML5 & clinical table reconstructor | `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test` |
| **Obsidian Plugin (`paperforge/plugin/`)** | `src/{main,settings,settings-v21-layout,i18n}.ts`, `src/client/{paperforge-client,node-transport}.ts` (Rust daemon-only transport; legacy Python installer/bridge removed), `src/views/{paperforge-base-view,dashboard,pdf-annotator,pdf-dark-mode,pdf-keymap,pdf-live-translation,pdf-selection-engine,reconstruct-reader,floating-orb,quick-switcher}.ts`, `src/uikit/{filter-bar,side-peek}.ts`, `src/services/{native-daemon,companion-bins,feedback,ui-reaction-registry}.ts`, `styles.css` | `npm run build && npm run typecheck && npm run gallery && npm run test && npm run bench`; root `npm run lint && npm run lint:css && npm run lint:obsidian-review`; `scripts/dev/run_all_ui_chaos.py` (4 Chromium harnesses, 17+ suites) |
| **Standalone Skills (`paperforge/skills/`)** | `paperforge/skills/paperforge/SKILL.md`, zero-dependency stdlib scripts `pf_deep.py` & `pf_bootstrap.py` (packaged as deterministic `paperforge-skills-<tag>.tar.gz` in `publish.yml`) | `python3 -I paperforge/skills/paperforge/scripts/pf_deep.py --help` (isolated mode, zero `import paperforge`) |
| **CI L0 Static Gates (`scripts/`)** | `check_version_sync.py` (SSOT: `paperforge/plugin/manifest.json`), `check_machine_paths.py`, `check_no_evidence_tracking.py`, `contracts_lint.py`, `check_module_graph.py` (Zero-Python aware) | All stdlib-only `python3 -I` checks pass cleanly |
| **Retired Legacy Python Core (ADR-024)** | Legacy `paperforge/*.py` package, 42.7K-line Python V3 OCR (superseded by `paperforge-ocr-rs v0.2.1`), `runtime_ops.rs` uv/Python installer, `local_query_worker`, `index` / `index.run`, and Python pytest shards | Retired cleanly; zero Python runtime required by end users or CI |

---

## 4. Cloud Development Setup & Verification Commands

### Prerequisites
- **Rust stable toolchain** (`cargo`, `rustfmt`, `clippy`; set `CARGO_BUILD_JOBS=2` on constrained cloud runners to avoid memory contention)
- **Node.js 20+ / npm** (for `paperforge/plugin/` and root Obsidian review lint)
- **Plain Python 3.11+** (stdlib-only for L0 static gates & `pf_deep.py`; no `pip install -e .`, no `pytest`, no `ruff` required)
- **Playwright Chromium** (`python3 -m pip install playwright && python3 -m playwright install chromium`) for real-Chromium UI chaos & `@2x` visual screenshot scripts

### Standard Verification Commands (Run from `<workspace>/PaperForge`)

```bash
# 1. CI L0 Static Gates (fast, <5s, stdlib-only — run before every commit/PR)
python3 -I scripts/check_version_sync.py
python3 -I scripts/check_machine_paths.py
python3 -I scripts/check_no_evidence_tracking.py
python3 -I scripts/contracts_lint.py
python3 -I scripts/check_module_graph.py --check
python3 -I paperforge/skills/paperforge/scripts/pf_deep.py --help

# 2. Rust Daemon & Reconstruct SDK
CARGO_BUILD_JOBS=2 cargo fmt --manifest-path crates/paperforge-reconstruct/Cargo.toml -- --check
CARGO_BUILD_JOBS=2 cargo clippy --manifest-path crates/paperforge-reconstruct/Cargo.toml --all-targets -- -D warnings
CARGO_BUILD_JOBS=2 cargo test --manifest-path crates/paperforge-reconstruct/Cargo.toml

CARGO_BUILD_JOBS=2 cargo fmt --manifest-path crates/paperforge-daemon/Cargo.toml -- --check
CARGO_BUILD_JOBS=2 cargo clippy --manifest-path crates/paperforge-daemon/Cargo.toml --all-targets
CARGO_BUILD_JOBS=2 cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1

# 3. Obsidian Plugin (Build + Typecheck + Gallery + Vitest + Strict Perf Benchmarks + Lints)
cd paperforge/plugin
npm ci
npm run build && npm run typecheck && npm run gallery && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench
cd ../..
npm run lint:css && npm run lint:obsidian-review

# 4. Real-Chromium UI Chaos Harnesses (4 harnesses, 17+ suites) & @2x UI Docs Refresh
python3 scripts/dev/run_all_ui_chaos.py
python3 scripts/dev/render_obsidian_ui_docs.py
```

### Runtime & Cache Paths (Generic)
- User companion binaries (`paperforge-daemon`, `paperforge-ocr-rs`, `paperforge-embed`, `paperforge-trans`, `paperforge-fetch`): `~/.paperforge/bin/`
- Vault-local engine storage: `<vault>/.paperforge/{config,exports,indexes,logs,ocr,trash}/`
- Organizer recovery mirror: `<vault>/.paperforge/config/org-snapshot.json`
- Unified SQLite SSOT: `<vault>/.paperforge/indexes/paperforge.db`

---

## 5. Remaining Backlog & Next Priorities for Cloud Dev

### Priority 1 — Cut Patch Release `PaperForge v2.1.11` (When Ready)
1. Review working-tree diff and commit logically grouped changes on `feat/v2.1.11-zero-python-rust-core` (never leave stray untracked scratch folders in the index).
2. Run `python3 scripts/bump.py 2.1.11` (strict patch bump `2.1.10 -> 2.1.11`, canonical SSOT `paperforge/plugin/manifest.json`) and update release notes (`paperforge/plugin/src/release-notes.json` / changelog).
3. Run all Zero-Python CI L0 gates + Rust (`paperforge-daemon` + `paperforge-reconstruct`) + Plugin build/typecheck/gallery/test/bench/lint + `run_all_ui_chaos.py`.
4. Open PR → verify full GitHub Actions CI (`All Checks Passed`) green → merge to `master` → push annotated tag `2.1.11` (triggers 6-target `paperforge-daemon` + Obsidian plugin + `paperforge-skills` GitHub Release with fail-closed `checksums.txt`).

### Priority 2 — Optional Companion Repo Patch Follow-Ups
- **`paperforge-fetch` (`v0.1.6`)**:
  - Relax over-strict `title mismatch` PDF verification heuristic that rejected valid HTTP 200 PDFs when PDF metadata/first-page header formatting differed slightly from Crossref title.
  - Accept bare PMCIDs cleanly in the `ncbi_pmc` verifier.
- **`PaperForge-trans` (`v0.4.4`)**:
  - Skip translating personal author-name blocks on Page 1 (e.g., avoid transliterating English author rosters into Chinese names).
  - Guard Page-1 right-column bleed into shaded abstract boxes on 2-column *Advanced Materials*-style layouts.

### Priority 3 — Next-Iteration Product Enhancements (From Round-2 Roadmap)
1. **Unified Centered Omnibar (`Alt+K` / `Ctrl+K`)**: Merge `Quick-Switcher` (`Ctrl+O`) and Orb `Spotlight` (`Alt+K`) into one top-third floating capsule (`95ms/75ms`, `0ms` local debounce) supporting fuzzy local search, `@` cross-lingual ONNX deep search, `>` commands, and `@web` federated OpenAlex/EuropePMC discovery with live IF/CAS preview and 1-click fetch.
2. **Modular Build-Time CSS Pipeline & UI-Hygiene Ratchet**: Split `paperforge/plugin/styles.css` into layered source partials (`tokens.css` → `uikit.css` → `base.css` → `companion.css` → `pdf.css` → `orb.css` → `settings.css`) bundled by esbuild/PostCSS, and add `scripts/ci/check_pf_ui_hygiene.py` ratcheting zero new hex/rgba literals, off-tier radii, sub-12px CJK text, duplicate selectors, and raw `new Notice(...)` calls in active views.
3. **Persistent MCP Reranker Warm Pool**: Eliminate cold reranker init overhead on persistent MCP `paperforge_retrieve` calls.
