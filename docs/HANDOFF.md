# PaperForge Cloud Development Handoff

> **Purpose**: Zero-ambiguity engineering handoff so a maintainer or AI coding agent opening this repository in a fresh cloud environment can understand every architectural decision, verify the entire stack, and continue shipping within 5 minutes.
>
> **Last updated**: 2026-12-25 · **Base tag**: `v2.1.10` (`0822f847`) · **Next planned release**: `v2.1.11` (patch bump, **not yet tagged/released**)

---

## 1. Current Git & Release Snapshot

### Main Repository (`LLLin000/PaperForge`)
- **Base commit / tag**: `0822f847` (`v2.1.10: 2-Tier PDF Tile Engine, Panel-Tracked Floating Orb & Incomplete Translation Repair (#512)`).
- **Working state**: All Wave 1–3 QA fixes, Unified SQLite Literature Organizer, AsterLab C1 UI overhaul, Day-1 Local ONNX Metadata Embedding, and EasyScholar 4-Layer Anti-IP-Ban hardening are implemented and 100% verified (Python + Rust + Obsidian Plugin + Live Sandbox E2E + CI L0 static checks).
- **Release status**: **NOT YET RELEASED / TAGGED as `v2.1.11`** (intentionally held for final review / release cut).
- **Bundle & hygiene snapshot**:
  - `paperforge/plugin/main.js`: **`1,478.5 KB`** (budget `< 1,500 KB`)
  - `paperforge/plugin/styles.css`: **`588.5 KB`** (budget `< 650 KB`, `0 !important`, `0 bare *`, `0 transition: all`, `0` off-tier `5/7/8/9px` radii)
  - `python scripts/check_version_sync.py`: `Canonical version: 2.1.10` (7/7 files in sync)

### Companion Repositories (Already Pushed & Published on GitHub Releases)
| Companion Repo | Released Tag | Commit SHA | Key Delivered Fixes |
| :--- | :--- | :--- | :--- |
| **`LLLin000/PaperForge-trans`** | **`v0.4.3`** | `f143dca` (over `0a295bf8`) | Bundled `paperforge-ocr` `--cancel-stdin` deadlock fix (`3.87s` vs `>8m` hang), 2-column layout detection & collision guard, disjoint math/citation placeholders (preserving clinical cutoffs `≥3 mg/L` & `[1]`–`[9]`), Ollama native `/api/chat` `think: false` + `/think` stripping, inline LaTeX `<sub>`/`<sup>` normalization, trailing heading extension-page fix |
| **`LLLin000/paperforge-fetch`** | **`v0.1.5`** | `e8fa05d` (over `82a78ccb`) | Redact `OPENALEX_API_KEY` in `check --json`, strict DOI-prefix gating for Elsevier/Springer TDM + Springer `/openaccess/jats` fallback, terminal batch job state (`completed`) + `NOT_FOUND` invalid DOI classification, honest expired WebVPN status (never fake `campus_direct_ok`), zero CWD `./out/` side effects on read-only commands, EuropePMC recursive `<ref-list>` extraction, per-run WebVPN circuit breaker & `900s` WAF cooldown |
| **`LLLin000/PaperForge-ocr`** | **`v0.2.1`** | — | Standalone OCR engine & `paperforge-ocr-rs` companion binary |
| **`LLLin000/PaperForge-embed`** | **`v0.2.0`** | — | Standalone `paperforge-embed` local ONNX sidecar (`potion-multilingual-128M`) |
| **`LLLin000/PaperForge-sdk`** | **`v0.3.1`** | — | Shared SDK crate (must sit as sibling `../PaperForge-sdk` when building `PaperForge-trans` locally) |

Pinned tags in `paperforge/plugin/src/services/companion-bins.ts` are already updated to `paperforge-trans v0.4.3`, `paperforge-fetch v0.1.5`, `paperforge-ocr-rs v0.2.1`, and `paperforge-embed v0.2.0`.

---

## 2. Complete Decision Log (Why Things Are Designed This Way)

> **Guardrail for Cloud Agents**: Every item below reflects an explicit product/architectural decision made with the project owner. Do **not** revert or "simplify away" these invariants without explicit user confirmation.

| # | Decision | Rationale & Non-Negotiable Invariant |
| :-: | :--- | :--- |
| **D-1** | **Unified `paperforge.db` for Literature Organization (No Dual SQLite)** | `org_folders` and `org_memberships` live directly inside `paperforge.db` (Schema v7, `_TIER0_PRESERVED_TABLES`). Avoids dual-DB split-brain and frontmatter write races, runs in `<0.5ms` ACID transactions, never touches `vec_*`/`body_units`/`object_units`/`build_state` (**0 vector rebuilds on folder moves**), and mirrors atomically to `.paperforge/config/org-snapshot.json` for lossless recovery across `memory build` shadow-DB swaps. |
| **D-2** | **Selective Read-Only Frontmatter Projection (`projects: [...]`)** | Rust daemon (`org_ops.rs`) is the sole atomic writer projecting `projects: [...]` onto **only affected `.md` notes** (untouched notes have 0 writes; 100% of user YAML/body/line-endings preserved). Zotero `collection_tags` stays strictly read-only upstream mirror. |
| **D-3** | **No Auto-Projection of Research Memory into User `.md` Notes** | User `.md` notes stay clean and human-sovereign. Do **not** auto-write `<!-- paperforge:memory -->` blocks into Literature Notes unless the user explicitly invokes an export/insert action. Support clickable `[[Key]]` / `[[Key|Alias]]` wikilinks inside Companion Memory & Annotations instead. |
| **D-4** | **Hybrid Native Obsidian UI (Keep High-Value Custom Controls)** | Build on native Obsidian surfaces (`registerBasesView`, `.base`, Properties, `Menu`, `hover-link`, `pf-theme-obsidian` host `--interactive-accent`), while **keeping superior custom research controls**: recessed `[表格 | 卡片]` toggle, collapsible `224px` Organizer Tree (`我的课题` + `Zotero 集合 [只读]` + smart views), Bottom Floating Selection Dock (`[移入课题 ▾]`, `[导出 ▾]`, `[建立索引]`, `补抓缺失 PDF`), and Screening-Grade SidePeek. |
| **D-5** | **AsterLab C1 Calm Aesthetic & L3 Zero-Jargon Copy** | `pf-theme-asterlab` uses 90/10 Monochrome Graphite (`#18181b`/`#f4f4f5`) + Instrument Amber (`#c87010`/`#f0a52b`) — no decorative violet on static KPIs/badges. Primary headers show 0 internal telemetry (`Rust 内核`/`SQLite`/`daemon`/`MCP` tucked under Tab 6 `存储与维护 → 高级与开发者选项`). Enforce `>= 12px` CJK floor, `HoverEndSlot` zero-reflow actions, Zero-Idle Orb, Darkroom `#0b0c0e` Lightbox, Dark-mode figure dimming (`opacity: 0.86`), and single global `LayerStack` LIFO Escape. |
| **D-6** | **Python ↔ Rust Sync Parity + Day-1 Local ONNX Embedding** | Canonical note path is `<lit_dir>/<domain>/<KEY> - <slug>/<KEY>.md`; external OS `pdf_path` never uses `[[...]]`; YAML omits duplicate `abstract:` (kept in note body + SQLite); `sync` immediately populates `papers` + `paper_fts` AND fail-soft runs local ONNX (`potion-multilingual-128M`) `:meta_abstract` embedding when installed (auto-upgraded to fulltext chunks post-OCR), paired with Title+Abstract TF-IDF `related` scoring. |
| **D-7** | **EasyScholar `.cc` + 4-Layer Anti-IP-Ban Protection** | Always target `www.easyscholar.cc` (never dead `.cn`). Keep all 4 anti-ban layers intact: 7-day SQLite negative cache (`easyscholar_miss`) + 90-day hit cache + normalized-name/ISSN dedup, `0.35s` politeness interval, `25`-journal per-sync cap with multi-sync backfill, and HTTP `429`/`403`/3-error circuit breaker with `15m` cooldown. |
| **D-8** | **Zero Fake-Green States Across Probes & Settings** | Never paint green `"已就绪"` / `"已保存"` / `"校园网直连"` on blank vaults, `VALIDATION_ERROR`, HTTP 401 auth errors, non-JSON WAF responses, absent Ollama models, or expired WebVPN (`webvpn_state="unconfigured"` reports calm `"direct"`/`"oa_only"`, never false-alarm `"webvpn_expired"`). |
| **D-9** | **Patch-Only Default Release Versioning (`X.Y.Z → X.Y.(Z+1)`)** | Across `PaperForge` and all companion repos, bump **only** the patch version (`Z + 1`) unless the maintainer explicitly requests a minor or major promotion. |
| **D-10** | **Zero Machine Paths or Secrets in Tracked Files** | Never commit personal paths, local vault names, or API keys into git. Always use `<vault>`, `<workspace>/PaperForge`, `~/.paperforge/`, and verify via `python scripts/check_machine_paths.py`. |

---

## 3. What Was Completed & Verified

### Module Map & Verification Matrix

| Subsystem | Key Modules Added / Modified | Verified Test & Gate Results |
| :--- | :--- | :--- |
| **Python Core (`paperforge/`)** | `paperforge/memory/org_store.py` (new), `paperforge/memory/{schema,builder,refresh,fts,paper_state,permanent,_columns}.py`, `paperforge/embedding/{builder,search,relations}.py`, `paperforge/retrieval/relations.py`, `paperforge/services/{sync_service,embedding,index_pipeline,memory_card_service,vault_engine,vault_upgrade}.py`, `paperforge/worker/{sync,asset_index,asset_state,ocr,ocr_document,ocr_health,ocr_render,repair,prune,status}.py`, `paperforge/journal_metrics.py`, `paperforge/lineage.py`, `paperforge/probes/ocr.py`, `paperforge/config.py`, `paperforge/commands/{auth,config,embed,ocr,retrieve,runtime_health}.py`, `paperforge/adapters/{zotero_paths,zotero_sqlite}.py` | **683/683** focused V3 OCR + writeback + rendering + figure suite; **508/508** modified-subsystem sweep + **288/288** milestone org/embed/related/status suite + **109/109** EasyScholar & journal metrics suite + **31/31** credentials tests + **11/11** `test_persona_swarm_py_core_fixes.py` + **10/10** `test_milestone_org_embed_related_fixes.py` + **7/7** `test_journal_metrics.py`; `ruff` 0 new errors |
| **Rust Daemon (`crates/paperforge-daemon/`)** | `src/org_ops.rs` (new), `src/{index_ops,main,kernel_router,sync_ops,query_ops,board_ops,brief,mcp,auth_ops,tool_bridges,supervisor,ocr_upgrade_eval}.rs` | `cargo test`: **219/219 passed** (`0` failed); `0` clippy warnings in `org_ops.rs` and all modified paths |
| **Rust Reconstruct (`crates/paperforge-reconstruct/`)** | `src/{html,loader,table,lib}.rs` | `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`: **15/15 passed**, `0` warnings |
| **Obsidian Plugin (`paperforge/plugin/`)** | `src/main.ts`, `src/client/paperforge-client.ts`, `src/views/{paperforge-base-view,dashboard,pdf-annotator,pdf-dark-mode,pdf-keymap,pdf-live-translation,pdf-selection-engine,reconstruct-reader,floating-orb,quick-switcher}.ts`, `src/uikit/{filter-bar,side-peek}.ts`, `src/{settings,settings-v21-layout,i18n}.ts`, `src/services/{companion-bins,feedback,ui-reaction-registry}.ts`, `styles.css` | `npm run build && npm run typecheck`: `0` errors; Full Vitest: **100 files (99 passed, 1 skipped), 1,342/1,342 passed**; `npm run bench`: **9/9 strict perf benchmarks passed** (2,000-paper Bases render `161.44ms`, filter `2.97ms`, checkbox `3.54ms`); `scripts/dev/run_all_ui_chaos.py`: **4/4 real-Chromium harnesses (17+ suites) passed, 0 console errors**; `@2x` Light+Dark visual inspection passed |
| **Cross-Language Live Sandbox E2E** | Fresh blank vault + read-only 16-paper Zotero snapshot + fresh `paperforge-daemon` + local ONNX + live `easyscholar.cc` | **All PASS**: `16/16` synced, `16/16` IF populated (`easyscholar.cc`), `16/16` `:meta_abstract` ONNX vectors auto-built on `sync` (`3.9s`), `paperforge related` ranks real domain matches #1–#3, `org.folder.create` + `org.assign` selective frontmatter writeback (`14/14` untouched notes byte-identical), `org-snapshot.json` written, `0` vector rebuilds (`16 -> 16`), 100% survival across `memory build` + `sync`, `native.fetch.diagnostics` reports calm `network_mode="direct"` & `webvpn_expired=false` on unconfigured vault |
| **CI L0 Static Gates** | `check_module_graph.py`, `check_machine_paths.py`, `check_version_sync.py`, `check_no_evidence_tracking.py`, `contracts_lint.py`, `test_technical_docs_sync.py` | **All PASS** (`226 contracts, 15 domains, COVERED=119, PARTIAL=96, MISSING=10, DEFECT=0, RULE=1`, `0` violations) |

---

## 4. Cloud Development Setup & Verification Commands

### Prerequisites
- **Python 3.12+** (with `pytest`, `ruff`, project editable install `pip install -e ".[dev,vector]"`)
- **Rust stable toolchain** (`cargo`, `rustfmt`, `clippy`; set `CARGO_BUILD_JOBS=2` on constrained cloud runners to avoid memory contention)
- **Node.js 20+ / npm** (for `paperforge/plugin/`)
- **Playwright Chromium** (`python -m playwright install chromium`) for real-Chromium UI chaos & `@2x` visual screenshot scripts

### Standard Verification Commands (Run from `<workspace>/PaperForge`)

```bash
# 1. CI L0 Static Gates (fast, <5s — run before every commit/PR)
python scripts/check_module_graph.py --check
python scripts/check_machine_paths.py
python scripts/check_version_sync.py
python scripts/check_no_evidence_tracking.py
python scripts/contracts_lint.py
pytest tests/test_technical_docs_sync.py -q

# 2. Python Focused Suites
pytest tests/unit/test_persona_swarm_py_core_fixes.py \
       tests/unit/test_milestone_org_embed_related_fixes.py \
       tests/unit/test_journal_metrics.py \
       tests/test_config.py tests/test_credentials.py tests/test_probe.py tests/test_sync.py -q

# Required OCR focused suite (must pass before any push touching OCR)
pytest tests/unit/ocr/ tests/test_ocr_v3*.py -q

# 3. Rust Daemon & Reconstruct SDK
CARGO_BUILD_JOBS=2 cargo test --manifest-path crates/paperforge-daemon/Cargo.toml
CARGO_BUILD_JOBS=2 cargo fmt --manifest-path crates/paperforge-reconstruct/Cargo.toml -- --check
CARGO_BUILD_JOBS=2 cargo clippy --manifest-path crates/paperforge-reconstruct/Cargo.toml --all-targets -- -D warnings
CARGO_BUILD_JOBS=2 cargo test --manifest-path crates/paperforge-reconstruct/Cargo.toml

# 4. Obsidian Plugin (Build + Typecheck + Vitest + Strict Perf Benchmarks + Bundle Budgets)
cd paperforge/plugin
npm ci
npm run build && npm run typecheck && npm run test && npm run bench
cd ../..

# 5. Real-Chromium UI Chaos Harnesses (4 harnesses, 17+ suites) & @2x UI Docs Refresh
python scripts/dev/run_all_ui_chaos.py
python scripts/dev/render_obsidian_ui_docs.py
```

### Runtime & Cache Paths (Generic)
- User companion binaries & runtime pointers: `~/.paperforge/bin/`, `~/.paperforge/runtime/pointer.json`
- Vault-local engine storage: `<vault>/.paperforge/{config,exports,indexes,logs,ocr,trash}/`
- Organizer recovery mirror: `<vault>/.paperforge/config/org-snapshot.json`
- Unified SQLite SSOT: `<vault>/.paperforge/indexes/paperforge.db`

---

## 5. Remaining Backlog & Next Priorities for Cloud Dev

### Priority 1 — Cut Patch Release `PaperForge v2.1.11` (When Ready)
1. Review working-tree diff and commit logically grouped changes on a release branch (never leave stray untracked scratch folders in the index).
2. Run `python scripts/bump.py 2.1.11` (strict patch bump `2.1.10 -> 2.1.11`) and update release notes (`paperforge/plugin/src/release-notes.json` / changelog).
3. Run all CI L0 gates + Python + Rust + Plugin build/typecheck/test/bench + `run_all_ui_chaos.py`.
4. Open PR → verify full GitHub Actions CI green → merge to `master` → push annotated tag `2.1.11` (triggers cross-platform `paperforge-daemon` + plugin GitHub Release).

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
