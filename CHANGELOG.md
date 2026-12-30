# Changelog

All notable changes to PaperForge.

---

## [Unreleased]

## [2.1.14] - Unreleased (Development Trunk)

### Added

- **Enterprise Closed-Loop Workflow & Living RFCs (`docs/rfcs/`, `docs/DEVELOPMENT-WORKFLOW.md`, `docs/DESIGN-SYSTEM.md`, `docs/DESIGN-AUDIT-MATRIX.md`)**: Established tiered RFC-first governance (`XC-2026-001..007` + atomic `FE/BE/FS` RFCs), a 42-component UX design audit matrix, consumer-driven TS AST IPC route coverage (`scripts/check_ipc_route_coverage.mjs`), L4/L4b zero-mock real-binary E2E, and L5 real Obsidian Desktop Electron CDP CI gates.
- **Fast Prerelease Channel (`.github/workflows/fast-prerelease.yml`)**: Added ~60-second plugin-only beta prerelease automation (`2.1.14-beta.x`) without touching Stable `Latest`.
- **Companion Binary Sync**: Pinned companion binaries in `companion-bins.ts` to `paperforge-ocr-rs v0.2.2`, `paperforge-trans v0.4.4`, `paperforge-fetch v0.1.7`, and `paperforge-embed v0.2.0`.

### Fixed

- **Wave 1 & Wave 2 Full-System Closed-Loop Sweep (140 Gaps Closed)**:
  - **PDF Reader, Translation & Reconstruct**: PDF.js-grade cursor-anchored wheel zoom, single-row 40px toolbar, side-by-side zoom/scroll sync, reconstruct translation alignment, and Companion lightbox zoom.
  - **Hub, Fetch & Zotero**: Auto-healed legacy `pf-inbox.base`, fixed status pill overlap & 2,000+ row virtual scroll stability, added global Obsidian checkbox shield, fixed Zotero WAL/ONNX sync hang, aligned Fetch with 7+1 source search bar UI, and closed the Chrome WebVPN unlock loop.
  - **OCR → Auto-Embed & Honest Probes**: Eliminated auto-embed deadlocks, allowed cloud post-OCR auto-embed when local ONNX is paused, exposed honest `embed` `binary_available` / `model_ready` in `kernel.state`, and accepted PaddleOCR `code=0` probes.
  - **Vault Upgrade, IPC & Skills**: Added native `runtime status` CLI, `--keys` support in `action run`, RAII `ExclusiveBarrierGuard` across upgrade paths, `finalize_on_parent_exit` Obsidian relaunch safety, Windows `replaceFileAtomicWithRetry`, Codex TOML MCP snippet, and offline zero-dep skills bundle download.

## [2.1.13] - 2026-12-27

### Added

- **PaperForge Hub & Dual Floating Organizer Cards**: Introduced `PaperForge Hub.base` with dedicated `projects` column, true `pf-inbox` split, dual floating organizer cards, and `paperforge-fetch v0.1.6` integration (`#517`).

### Fixed

- **Full-Stack Real-Machine Hardening (`#518`)**: Hardened Fetch/WebVPN unlock flows, Base virtual scroll/checkbox/drag-drop/column alignment, side-by-side PDF zoom sync, live translation & OCR rebuild, Settings/Companion interactions, and Daemon/MCP reliability.

## [2.1.12] - 2026-12-26

### Added

- **Unified `pf-inbox` State Machine & Fetch/Project-Tree Linkage (`#516`)**: Connected Fetch downloads directly to the unified SQLite project tree (`我的课题`) and `pf-inbox` triage state machine, with companion binary synchronization.

### Fixed

- **Zero-Python QA Hotfixes (`#515`)**: Resolved frame-by-frame flicker, RPC error surfacing, layout shift (CLS), and GUI E2E edge cases following the Zero-Python Rust Core cutover.

## [2.1.11] - 2026-12-25

### Added

- **Full Zero-Python Rust Core Cutover (ADR-024)**: Retired the legacy `paperforge/` Python runtime package, 42.7K-line Python V3 OCR stack, `runtime_ops.rs` uv/Python installer, `local_query_worker`, and redundant `index` / `index.run` pipeline. All core workflows (Zotero sync, EasyScholar `.cc` 4-layer anti-IP-ban journal metrics, Day-1 `:meta_abstract` local ONNX embedding via `paperforge-embed`, IDF-weighted Title+Abstract TF-IDF + vector `related` scoring, native `ocr --dry-run` / `ocr`, native `skill sync-hub`, and all 16 MCP tools) now run natively in Rust `paperforge-daemon` + companion Rust binaries.
- **Unified SQLite Literature Organizer Workbench (ADR-020)**: Added `org_folders` and `org_memberships` directly inside `paperforge.db` (Schema v7) with atomic `.paperforge/config/org-snapshot.json` recovery mirror, zero vector rebuilds on folder moves, selective read-only `projects: [...]` frontmatter projection (`org_ops.rs`), collapsible `224px` Organizer Tree (`我的课题` + read-only `Zotero 集合`), and bottom floating selection dock (`[移入课题 ▾]`, `[导出 ▾]`, `[建立索引]`, `补抓缺失 PDF`).
- **AsterLab C1 UI Refresh & Pro PDF Engine (ADR-023)**: Adopted 90/10 Monochrome Graphite + Instrument Amber aesthetic (`pf-theme-asterlab`), global `LayerStack` LIFO Escape & `ToastQueue`, Zero-Idle Floating Orb, Darkroom `#0b0c0e` Lightbox, exact CTM PDF image XObject dark-mode protection, and L3 zero-jargon copy across primary views while shrinking `main.js` by ~66 KB (`1,435 KiB < 1,500 KB`).
- **Companion Ecosystem Sync**: Pinned companion binaries in `companion-bins.ts` to `PaperForge-trans v0.4.3`, `paperforge-fetch v0.1.5`, `paperforge-ocr-rs v0.2.1`, and `PaperForge-embed v0.2.0`.

## [2.1.0] - 2026-12-22

### Added

- **Minimalist Darkline/Linear UI Redesign (`styles.css`, `settings-v21-layout.ts`, `settings.ts`, `i18n.ts`)**: Consolidated PaperForge styles into a unified Darkline/Linear hairline design system with zero `!important` declarations (`npm run lint:css`). Replaced legacy multi-box Settings with 6 flat segmented tabs (`overview` / `zotero` / `ocr_embed` / `reading_trans` / `fetch` / `kernel_storage`), a live `kernel.state` health strip, lazy-rendered Help disclosure, and strict save-vs-test error separation via `resolveUiReaction`.
- **Precision Halo Floating Action Orb (`floating-orb.ts`, `main.ts`)**: Added a unified `38×38` frosted-glass Floating Action Orb with a `42×42` SVG progress halo ring (`tabular-nums` %, idle breathing dot, completion ripple), leftward Hover Peek pill, upward staggered Fan-Out menu (`search`, `fetch`, `queue`, and contextual `bilingual` inside PDF views), inline hybrid `nativeEmbedSearch` popover with anchor jumps, and a Chrome-backed Fetch Popover (`paperforge-fetch v0.1.3` with multi-line paste, `.bib`/`.ris` drag-drop, Zotero collection pre-selection, and honest `done` / `needs_login` / `failed` states).
- **Base Frozen-px Column Resizing (`paperforge-base-view.ts`)**: Upgraded table column resizing to snapshot all `<col>` widths into frozen integer pixels on drag start so sibling columns never shift or squeeze, with an accent resize guide, live pixel pill, `pointercancel` rollback, and double-click column reset.
- **Unified 4-Lens Companion Sidebar & 0 ms Live Bilingual Translation Layer (`dashboard.ts`, `pdf-annotator.ts`, `pdf-live-translation.ts`)**: Upgraded Companion Sidebar to a dual-mode layout — Single-Paper Mode (`Paper Pulse Strip` with mutually exclusive `大纲` / `记忆` / `图表` / `批注` lenses, leftward figure Zoom Peek, `3px` color-bar annotations with `All`/`Me`/`Agent` filter, and `side_by_side` auto-yield) and zero-duplication Library Mode (`Zotero 集合`, `待办雷达`, `最近阅读`). Added a 4-mode Live Bilingual PDF layer (`original` / `overlay` / `bilingual` / `side_by_side`) backed by `PaperForge-trans v0.2.0` (`trans-layout.json`) with normalized bbox positioning, protected figure/table/formula masks, instant `Alt` original-text reveal, bidirectional cross-highlighting, and viewport-first page caching.
- **SDK-Aligned Canonical Config & Native Companion Bridges (`config_ops.rs`, `tool_bridges.rs`, `kernel_router.rs`, `paperforge-client.ts`)**: Expanded canonical config from 23 to 29 SDK-aligned fields (aligned with shared `PaperForge-sdk v0.3.0` `paperforge-formats`) including `ocr_provider`, `mineru_ocr_mode`, `trans_default_view`, `trans_target_lang`, `fetch_default_collection`, and `fetch_unpaywall_email`. Added native `tool_bridges.rs` RPCs (`native.trans.{status,layout}` & `native.fetch.{status,run}`) with sibling/PATH auto-detection, `kernel.state` capability exposure, and typed TypeScript client methods with clean `null` fallbacks for older daemons.

### Fixed

- **Companion Bridge Flag & Cache Alignment (`tool_bridges.rs`, `docs/handbook/02-config-auth-and-runtime.md`)**: Aligned `FetchBridge::handle_run` to pass `--jsonl` and parse the final JSONL result object for `paperforge-fetch v0.1.3`, added `translated_pages` detection so `native.trans.layout` hits the sub-millisecond cache fast-path (~0.46 ms median) against `paperforge-trans v0.2.0`, and synchronized the 29-field config handbook and compiled technical reference.

## [2.0.44] - 2026-12-21

### Added

- **Unified All-Rust Kernel & Operational CLI (`kernel_router.rs`, `ocr_artifact.rs`, `auth_ops.rs`, `probe_ops.rs`, `supervisor.rs`, `ops_misc.rs`, `storage_ops.rs`, `versions_ops.rs`, `ocr_conflicts_ops.rs`)**: Consolidated daemon command routing behind `kernel_router.rs` with `kernel.state` / `kernel.capabilities`, canonical OCR v2 artifact resolution, OS keyring credential management (`auth_ops.rs`), `config migrate`, native capability probing (`probe_ops.rs`), zero-pollution `embed_bridge` + `embed.db` synchronization, native zero-Python job supervision (`sync` / `ocr` / `embed` / `embed.model_install` / `setup`), and native operational commands (`storage compact`, `versions`, `ocr conflicts`, `reconcile` / `vault.reconcile`, `action`, `render audit`, `repair`).
- **16 Native Rust MCP Tools & Dynamic PDFium Renderer (`mcp.rs`, `pdf_render_ops.rs`, `annotations_batch_ops.rs`, `deep_read_ops.rs`, `memory_log_ops.rs`, `related_ops.rs`, `lookup_status_ops.rs`)**: Cut all 16 MCP tools over to native Rust (eliminating Python fallbacks, including `paperforge_paper_context`) and added a dynamic `libloading` `libpdfium` renderer (`view-pdf` PNG fast-path/render and `area` JPEG crop) with zero compile-time PDFium link or C build deps.
- **UI Reaction Registry & Companion Pin (`ui-reaction-registry.ts`, `companion-bins.ts`)**: Added centralized UI reaction registry and bumped the `paperforge-ocr-rs` companion pin to `v0.2.1` (with pure-Rust cloud OCR and offline `native_pdf`).

### Fixed

- **1.5.11 Legacy Upgrade & Error Clarity (`settings.ts`, `styles.css`, `node-transport.ts`, `paperforge-client.ts`)**: Fixed 1.5.11 legacy upgrade detection and migration flow, separated OCR key-save errors from connectivity-test errors, eliminated duplicate toast on Embedding provider toggle, connected `retrieve()` (`vault` + `pdf_anchor`) and zero-Python `job.stream` RPCs, and resolved WCAG AA contrast, spacing, and double-prefix issues verified by `@2x` Light/Dark visual QA.
- **11-Scenario Zero-Python Real-Environment Matrix Fixes (`supervisor.rs`, `query_ops.rs`, `mcp.rs`, `board_ops.rs`, `native_engines.rs`, `sync_ops.rs`, `ops_misc.rs`)**: Resolved 6 production bugs caught in a Python-stripped release-binary matrix (11/11 PASS): Cloud OCR queue `items` / `[[wikilink]]` parsing and `paperforge-ocr-rs` flags/env wiring; `retrieve` CLI reading `data.metadata.hits`; native `paperforge_paper_context` and `with_anchors` plain-fulltext fallback; legacy 1.5.11 OCR plain-fulltext read fallback; SQLite online backup API fallback for Windows active WAL locks (`ERROR_LOCK_VIOLATION` os error 33) without copying `-shm`; and `render audit` positional keys and `status`->`state` normalization.

## [2.0.43] - 2026-12-21

### Fixed

- **Native Rust Sync OCR Path Discovery (`sync_ops.rs`)**: Discovered moved/legacy `.paperforge/ocr/<KEY>/fulltext.md` and `json/result.json` (or `derived/blocks.structured.jsonl`) bundles even when `meta.json` is absent, populating `fulltext_path`, `ocr_md_path`, `ocr_json_path`, and `ocr_status: "done"` into `formal-library.json` and `paperforge.db` so `paperforge read --source fulltext` succeeds immediately after cutover (fixing `legacy-fulltext-readable` in `Publish` run `50768599618`).

## [2.0.42] - 2026-12-21

### Fixed

- **Native Rust Sync Post-Upgrade Settlement (`sync_ops.rs`, `index_ops.rs`)**: Fixed the production migration hang caught by `Publish` run `50760513637` where the native Rust `sync` fast-path wrote `formal-library.json` and Formal Notes without projecting synced papers into `paperforge.db` or clearing `.paperforge/vault-manifest.json`'s `post_upgrade_sync_pending` flag. Added `refresh_papers_in_db()` (`papers` / `paper_aliases` / `paper_assets` / `paper_fts` atomic upsert without modifying `ocr_catalog` or unrelated rows), fail-closed clearing of `post_upgrade_sync_pending` only on successful full sync (preserving `heal_pending` and all other manifest fields), and wildcard `["*"]` collection scope normalization to `ScopeMode::AllowAll`.

## [2.0.41] - 2026-12-21

### Zero-Python Core Workflows in Rust

- **Native Zotero SQLite Sync (`sync_ops.rs`)**: Migrated `paperforge sync` to native Rust, reading Zotero SQLite directly to materialize Formal Notes and `formal-library.json` without a Python worker.
- **Native Memory Indexing (`index_ops.rs`)**: Migrated `memory build` and `memory status` to Rust, compiling OCR `derived/` and `structure/` artifacts directly into `paperforge.db` (v7 schema + FTS5).
- **Native Health & Diagnostics (`health_ops.rs`)**: Migrated `dashboard`, `runtime-health`, and `doctor` to Rust (`<5–70 ms`, `python_worker_available: false` safe).
- **Daemon `retrieve` Routing (`query_ops.rs`)**: Routed CLI `retrieve` through the warm `embed_bridge` so hybrid search stays fast and Python-free when the companion binary is present.

### Companion Rust Binary Auto-Distribution & Warm-Bridge Cutover

- **Companion Binary Manager (`companion-bins.ts`)**: Added fail-closed, SHA-256-verified HTTPS download (zero `child_process`, temp-file + atomic rename, official GitHub `checksums.txt`) into `~/.paperforge/bin/` alongside `paperforge-daemon` for:
  - `PaperForge-embed v0.2.0` (6-target `-musl` Linux builds).
  - `PaperForge-ocr v0.2.0` (6-target `-gnu` Linux builds with new pure-Rust `mineru` & `paddleocr` cloud HTTP providers plus offline `native_pdf`/`preparsed`).
- **`retrieve()` Warm-Bridge Cutover (`paperforge-client.ts`)**: Switched plugin `retrieve()` to RPC-first `native.embed.search` (sub-2 ms warm Model2Vec+FTS5 hybrid search) with transparent CLI fallback when the warm bridge is unavailable.

### Ecosystem Releases

- Published upstream releases: `PaperForge-sdk v0.2.1`, `PaperForge-embed v0.2.0`, `PaperForge-ocr v0.2.0`, `Paperforge-fetch v0.1.2`, and `PaperForge-trans v0.1.5`.

## [2.0.40] - 2026-12-21

### Native Rust Daemon & SDK v0.2.1 Cutover

- **Unified Native Engines (`paperforge-sdk` / `paperforge-ground` / `paperforge-zotero` v0.2.1)**: Integrated lock-free Zotero detection (`zotero.detect`), exact quote/figure/table grounding across `derived/`, `structure/`, and root artifacts (`SpaceBBox` compatible), and an OCR-only `SdkBridge` that resolves standalone `paperforge-ocr-rs` (`PAPERFORGE_OCR_BIN` -> sibling binary -> Python fallback) plus fast `ocr.rebuild_structure`.
- **Native Rust PDF Annotations, Fulltext Preview & Embed Bridge**: Cut PDF annotations CRUD and fulltext preview over to Rust in `paperforge-daemon` (`annotations_ops.rs`) for sub-10 ms responses without Python cold starts, and added a warm `paperforge-embed serve --stdio` bridge (`embed_bridge.rs`) with lifecycle supervision.
- **Shared Host Transaction Shell**: Extracted the shared host transaction lifecycle and standardized SDK error codes into `paperforge/integrations/_host_tx.py` for cleaner, consistent `pfocr` adapter execution.
- **Audit Gate Fix**: Whitelisted Zotero SQLite `libraries` and `deletedcollections` tables in `S12_polyglot_schema_parity` (`scripts/backend_audit.py`) so Rust Zotero fixture tests do not trigger false parity failures.

### Obsidian Plugin Native RPC Wiring

- **Native Rust Client Cutover**: Wired `zoteroDetect`, `nativeGroundQuote`, `sdk.ocr.*` capability/doctor/provider checks, and embed bridge status RPCs in `paperforge-client.ts`.
- **Live Grounding Upgrade**: Added `nativeGroundQuote` upgrade paths in `PaperForgePdfView` to promote margin-fallback highlights and deep links to verified source rects against native OCR inventories.
- **OCR Engine Readiness Badge**: Surfaced `sdk.ocr.*` readiness status directly in the OCR diagnostic modal with localized labels.

### Darkline-Inspired PDF Reader Upgrades

- **Color-Preserving Oklab Dark Mode (`pdf-dark-mode.ts`)**: Replaced blunt CSS inversion with 0°-hue-shift Oklab luminance remapping (12-step binary-search chroma clamping, 2048-entry direct-mapped cache), 4096-sample medical/photo/histology image protection with gentle dimming, calibrated dark-mode highlight bands, and CSS fallback when canvas readback is unavailable.
- **Measured Margin Rail & Visual Polish**: Implemented real `offsetHeight`-measured, collision-free margin rail layout (`rAF` re-layout with active-note vertical pinning), a 150 ms loading hold before shimmer placeholders, and explicit `tabular-nums` on page, zoom, and search counters.
- **Persistent Inline Error Pill & Unified Keymap (`pdf-keymap.ts`)**: Replaced auto-dismissing notices for recoverable PDF failures with a persistent inline `role="alert"` / `aria-live="assertive"` error pill (duplicate `×N` badge, retry/dismiss), and unified keyboard dispatch plus tooltip labels in a single declarative `PDF_KEYMAP_ENTRIES` table.

## [2.0.39] - 2026-12-18

### Background Update Isolation & Faster Release Pipeline

- **Frontend/Background Decoupling**: `paperforge:state-changed` now carries `progressOnly`, `assetsChanged` and precise `changedKeys` derived from `.state-seq.json` hints plus snapshot row diffs; Base table progress ticks only patch the live row/activity strip and never rebuild the table, non-data events are ignored by tables, companion and PDF reader, and data renders are coalesced (80 ms) with redundant `onDataUpdated` renders skipped.
- **Companion & PDF Scope Reduction**: Companion progress ticks update only the activity strip; the upgrade banner and library snapshot rebuild only when their signatures change (no more clearing the memory cache or rebuilding global mode on every refresh). PDF annotation reloads only when the changed keys include the open paper or a broad data refresh occurs.
- **Background Contention Guards**: Convergence auto-sync / auto-embed ticks skip while another daemon/OCR/index job is active; while Settings is open, background read-model invalidation coalesces into one debounced `probeAll` instead of spawning Python per terminal/notice event.
- **Faster, Fail-Closed Release Pipeline**: `stage-candidate` builds core artifacts immediately in parallel with CI; a new `freeze-candidate` job combines core + 6 native daemons; Windows real-Obsidian verification overlaps the full CI run; the `All Checks Passed` gate moved to the `publish` job so no release is created before full CI is green, while `chaos-gate`, `cross-os-desktop-gate`, checksums and immutable-asset verification remain mandatory. Duplicate plugin test/lint reruns were removed from staging (already gated by the same-SHA check), and Cargo/Obsidian caches were added.

## [2.0.38] - 2026-12-17

### Offline Local Ingestion, Retrieval & Knowledge Accuracy

- **Zero-API Born-Digital PDF Extraction (`NativePdfTextProvider`)**: Added `paperforge/providers/native_pdf.py` backed by Apache-2.0 `pypdfium2` (lazy-imported), enabling offline, zero-API-key, HIPAA/IRB-safe text + bbox + reading-order extraction for born-digital PDFs (~2–5 ms/paper warm) alongside full OCR reliability fixes (HTTP 429 `Retry-After` backoff, pooled `requests.Session`, explicit HTTP timeouts, `pfocr` degradation propagation, streaming 64 KB PDF hashing, in-memory `--diagnose --live` probe, Table 1 HTML/Markdown preservation with `colspan`/`rowspan`, and reduced `.pfocr-bundle/` duplication).
- **Vector Math & Local ONNX / Keyless Ollama Fixes**: Fixed critical L2-vs-cosine similarity conversion in `embedding/search.py` (`1 - d²/2` for L2 `vec0` tables), unblocked `onnx_local` and keyless localhost Ollama across CLI, `runtime_health.py`, and `index_pipeline.py`, added SHA-256 verification and `PAPERFORGE_HOME` support in `local_model_manager.py`, switched `vec0` writes to packed binary float32 with single-connection batched commits, added Contextual Retrieval prefixes + CJK-safe chunking, and removed duplicate `vec_*_meta.text` storage on new builds.
- **Biomedical & CJK Search Quality**: Removed the erroneous global `"RCT" -> "rotator cuff"` rewrite, fixed `query_planning.py` 8-letter English word misclassification (`patients`/`diabetes`) and hardcoded domain terms, added FTS5 hyphen quoting (`"PD-1"`, `"COVID-19"`) and mixed EN+CJK fallback, and prevented AI `critique` annotations from leaking into `user_annotations`.

### Rust Daemon, Sync Safety & Control Plane

- **Crash-Proof Rust Sidecar & 16-Tool MCP Parity**: Switched `paperforge-daemon` release profile to `panic = "unwind"` with per-request `catch_unwind` and removed fatal `.unwrap()` paths (`config_ops.rs`, `fs_arena.rs`), added bounded Python delegation semaphore and atomic-write `AtomicU64` nonces, fixed `paperforge_pull` (`id`/`ids`), `paperforge_log_write` provenance, `paperforge_memory_refine` custom/batch facets, added `paperforge_deep_read` (16 MCP tools total), and populated paper `title` on `QuarantinedPaperItem`.
- **Windows OneDrive & Multi-Device Safety**: Fixed Windows `FILE_ATTRIBUTE_REPARSE_POINT` (`0x0400`) detection via `st_reparse_tag` across all 6 Python + Rust (`fs_arena.rs`) locations so OneDrive Files On-Demand vaults scan accurately; relocated cloud-unsafe SQLite WAL / lock files safely with cloud-sync detection, `STO-015` schema forward-compatibility refusal, and bounded `WriterLock` timeouts for UI annotations.
- **Sync, Repair & Startup Performance**: Lazy-loaded `filelock` in `config.py` (cutting Python CLI cold start from ~230 ms to ~121 ms), eliminated O(N²) `repair.py` reloads, fixed 3 GB `lineage.py` full-table loads, fixed `asset_index.py` broken-frontmatter preservation / `export_hash` fastpath / multi-collection aggregation, diff-guarded `paper_meta.py` writes, added `zotero_sqlite.py` `libraryID` filtering, fixed `actions/chain.py` O2 failure scope and `SetupChecker` seedless `uv` support, and cut fastpath Zotero sync snapshot/walk churn.

### Human-Centered Reading & Control Center UX

- **PDF Reader, Base Table & Companion Overhaul**: Added Paper / Sepia / Dark PDF reading themes (with smart image counter-inversion), real on-page search highlight boxes (`Enter`/`Shift+Enter`/`Esc`), multi-line quote unwrap for clean Markdown blockquotes, keyboard capture shortcuts (`1–5`/`H`/`U`/`N`/`Alt+←/→`/`Alt+Drag`), and a dedicated visual Figures & Tables inspector tab; collapsed Companion author walls, normalized negative BM25 scores, docked search into `.nav-header`, and restored MCP-aware `/pf-deep` + `"Ask AI"` handoffs; enforced 34 px single-line Base rows with `Q1`/CAS pills, UIKit `FilterBar`, and `Space` `SidePeek` preview.
- **CSS Cascade Rescue, Onboarding & Bilingual Ops**: Eliminated Obsidian host-variable writes on `body` (fixing Dark Mode `--text-on-accent` cycle and `pf-theme-zinc` theme hijack), raised `--pf-text-subtle` to WCAG AA across all 4 presets, fixed Settings single-line labels and recovery-title ellipsis, added `WelcomeModal` with Store-compliant opt-in engine download consent, fixed `local_onnx` Express fall-through, inlined OCR API key with eye toggle, added live `Auto / 中文 / English` Language switcher, localized `storage-explorer.ts` and `ocr-diagnostic-modal.ts`, and rendered clickable paper titles in recovery lists.

### Store Compliance, CI & Documentation

- Removed `builtin-modules` from plugin dependencies, aligned `scripts/bump.py` 4D `minEngineVersion` decoupling, fixed `scripts/ci_shard.py` 4-shard CI parity, tightened `PF_BENCH_STRICT=1` performance budgets, reconciled v3 16-tool MCP Agent Skills + O(1) `finalize.py`, and refreshed `README.md` + bilingual in-app `docs/help/` guides.

## [2.0.37] - 2026-12-15

### Reliability & User-Experience Release Candidate Closure

- **State Consistency**: state-seq pending confirmation now requires a valid snapshot seq; stale lower-seq snapshots cannot overwrite applied data unless a reset is observed through `.state-seq.json`; read-exhausted fallback retains previously observed pending; concurrent refresh serialized; structured background error logging.
- **Citations & IME**: Tab accepts the selected citation suggestion; Enter/Tab/mouse selection consistently closes the popover and restores the cursor; Obsidian auto-closed `]` consumed; compositionstart/end and `editor.cm.composing` guards prevent IME interference.
- **Deep Links & Errors**: Real Obsidian overwrites query `action` with the protocol name, so links now use `target=`; strict positive page range, sanitized params, localized notices and structured logs for invalid action/params/missing key/target-not-found/internal failures; PDF page bounds respected.
- **Data Safety**: strict skill-sync success schema before signature persistence; byte-safe `annotations.jsonl` append/recovery and compaction protection; OCR redo rollback preserves user notes/annotations/reading logs byte-for-byte; prune preserves user-owned folders without PaperForge provenance and keeps trash recovery.
- **Host Compatibility**: protocol E2E dispatch adapter supports both Obsidian 1.11.4 (`protocolHandlers` / `window.OBS_ACT`) and newer `protocolHandler.dispatch`; verified in latest and earliest H1 matrix cells; real-host multi-select files-menu batch OCR and editor-menu citation tests added.

## [2.0.36] - 2026-12-14

### Standards-Audit Patch: Restored PDF/Control CSS, Protocol Hardening & Performance Correction

- **CSS Restorations**: Restored PDF annotation color/kind rules (highlights, agent variants, underline/strikethrough/area/textbox/note), PF-scoped checkbox/select/input styling (with working checked fill), button press transitions and scrollbars; fixed contrast on status detail and citation-key chip; fixed narrow right-sidebar search dock segmented buttons and 2-column snapshot pills.
- **Protocol & Deep Links**: Sanitize `obsidian://paperforge` params (control chars, length caps, positive-int page, ann allowlist); escape PDF annotation IDs in selectors (`CSS.escape`); `open-companion` falls back to snapshot rows when local index cache is unbuilt; skillSync skips signature on partial errors and honors `PAPERFORGE_HOME`.
- **Reliability/Perf**: Fixed `journal_metrics` SQLite cache wrong path + unclosed connection; removed net-negative Rust `table_columns` cache (kept PRAGMAs/mmap/`citation_key`); added bounded retry to state-seq watcher on transient read failures.

## [2.0.35] - 2026-12-14

### Right-Sidebar Companion, `[@` Citation Completion & Full-Stack Performance Slimming

- **Obsidian Integration**: Research panel now docks in the right sidebar by default (`ensureSideLeaf` with fallback), with narrow-sidebar responsive grids/header/search rules; `[@` editor completion inserts real `[@citekey]` citations (suppressed in code blocks/frontmatter/inline code/math, refreshes empty snapshot); `obsidian://paperforge` gains `open-companion` and `search` actions; Markdown-only editor context menu adds Insert Citation.
- **Performance**: Production build strips UI Gallery/dev commands; dead CSS/i18n removed while restoring accidentally deleted global typography/box-sizing rules; Python SQLite connections get unified PRAGMAs; Rust read-only queries enable mmap + bounded `table_columns` cache keyed by table SQL identity.
- **Fixes**: Restored appearance-cycling commands (preserving existing hotkeys); skill-sync signature now fingerprints hub skill + `agent-installs.json` and only persists on success; localized missing-paper placeholder; regression tests for replaced-DB schema cache and Windows mmap file replacement.

## [2.0.34] - 2026-12-13

### Release Gate Fixture Alignment

- **Windows Staged-Release Migration Fixture (`windows_migration_runner.py`)**: Aligned the `ZOTKEY01` legacy OCR fixture with strict `pfocr` postprocess validation (`>= 1000B` `result.json` and `>= 500B` multi-page `fulltext.md`) so post-cutover `heal_vault_progressive` backfill and `paperforge read --source fulltext` succeed end-to-end.

## [2.0.33] - 2026-12-13

### Setup Decision-Tree Race Fix & CI Preflight Gate

- **Setup Decision-Tree (`setup-decision-tree.ts`)**: Prevented already-synced stale libraries (`library.index_stale`) or active sync failures (`lastAutoSyncError`) from being demoted back to initial Step 2 `zotero_scope_required` when asynchronous Zotero collection detection completes.
- **Local Preflight & CI Hygiene (`scripts/preflight.py`, `scripts/check_module_graph.py`)**: Added fast local preflight gate (`npm run preflight`) and eliminated line-number ratchet and CI VM performance jitter fragility.

## [2.0.32] - 2026-12-13

### Explorer-Grade Native Rust Storage Engine, Auto Main-PDF Conflict Resolver & UX Polish

- **Explorer-Grade Native Rust Storage Engine & VaultWorld State Machine (`vault_world.rs`, `fs_arena.rs`, `trash_engine.rs`, `storage_ops.rs`, `storage-explorer.ts`, `virtual-list.ts`)**: Added native Rust `VaultWorld` unified state engine, `FsArena`, `TrashBatch`/`TrashIndex` checkpoints, Win32/POSIX filesystem watcher, non-blocking streaming storage operations, closed-loop `db_compact`/`purge`, virtualized `StorageExplorer` UI with grouped Trash and minimalist UI Gallery styling, and unified `ActivityRuntime`.
- **Auto Main-PDF Identification, Fast OCR Conflict Resolver & Unified OCR State (`pdf_selector.py`, `ocr_conflicts.py`, `settings.ts`, `query_ops.rs`)**: Added zero-PyMuPDF main-article PDF auto-selector (`xxhash` + `pypdfium2` + stat cache), retired legacy `OcrWorkspaceView` (keeping `VersionRestoreModal`), added inline OCR Conflict Resolver with instant `ocr_catalog` lookup, automatic stale-conflict self-healing, and timeout retry, and unified Rust/Python OCR state classification (cleanly separating `no_pdf`, `pdf_missing`, and `source_conflict` from chargeable OCR).
- **Closed-Loop Auto-Embedding & Settings Reliability (`supervisor.rs`, `embedding.py`, `settings.ts`, `styles.css`)**: Closed startup and retrieval-refresh auto-embedding loops with accurate pending denominators, deferred auto-embed cleanly during active OCR with visible status, eliminated Settings re-render flicker, fixed narrow-width Control Center grid & Nielsen usability gaps, and removed the redundant client-specific Target Platform selector from the client-neutral Agent Integration view.

### OCR recovery and source checks

- Each library paper now has one OCR state and next action. Papers without a PDF, unavailable attachments and conflicting sources are separate from chargeable reprocessing. A partial inventory cannot launch a batch.
- Local repair checks the source and the finished output before reporting success. An unconfirmed cloud submission needs review; existing jobs are recovered before any new upload.
- The first OCR check after upgrade fills missing source evidence locally. `paperforge engine sync-ocr-plan` refreshes missing or changed references without submitting OCR.

### Settings, migration and background activity

- Large-library upgrades distinguish saving, cache cleanup and restart. Existing OCR folders stay intact; older same-name folders go to `.paperforge/backups/legacy-conflicts/`, excluded from ordinary backup cleanup. Failed moves stay pending.
- Zotero setup distinguishes selected collections from the entire library. An unresolved selection or failed configuration write blocks sync. Installation, first import and reading readiness are separate steps.
- Background progress no longer rebuilds the settings form on every tick. Model downloads, indexing and local OCR repairs have distinct activity labels. Credential storage and successful connection tests are reported separately.
- OCR counts separate papers without PDFs. Settings also improve search, agent connection details, keyboard access, storage feedback and offline diagnostics.

---

## [2.0.31] - 2026-12-11

### Pending Heavy-Cutover Completion, Verified Settlement & Exact-Candidate Desktop Gate

- Pending OCR folder migrations open a confirmation without scanning the whole library again. Confirming moves only the remaining folders, without repeating base migration or changing Zotero settings. Reopening the vault resumes organization and sync.
- Closing Obsidian on Windows no longer stops the folder move that was scheduled to run after the vault window closes.
- Settings no longer show zero parsed papers while existing OCR results are waiting to move.
- Settings keep the upgrade action visible when the engine check finishes before the library check. A background refresh no longer replaces a healthy engine status with “Check Failed”.
- Expand the OCR retry list to see affected papers and recovery steps. The list stays open when progress updates.
- After an upgrade, organization stays pending until verification passes. The first full Zotero sync also makes papers searchable before clearing the pending state; partial or failed runs stay pending.
- Cancelling a runtime install now only says “cancelled” when the background job really stopped; detached installs clearly say watching stopped while installation continues, and reopening Settings reattaches without starting a second install.
- Background Activity distinguishes local OCR upgrades from new OCR and advances as each paper finishes. Vector builds show a fraction only when the worker reports a valid count; successful retries replace stale failure notices.

---

## [2.0.30] - 2026-12-11

### Fast Legacy-Vault Auto-Upgrade, Full Lifecycle UX Polish & `paperforge-ocr` v0.1.5

- **Bundled `paperforge-ocr` v0.1.5 (`ocr-engine.lock.json`)**: Updated the pinned OCR engine lockfile to `LLLin000/PaperForge-ocr@v0.1.5` (`model_bundle_version: 2026.12.11-v7-voe-unified`, `stage_versions`: `semantics=3, figure_assoc=4, table_assoc=4`) with verified release SHA-256 checksum parity.
- **Heavy-Vault Offline Cutover Reliability (`query_ops.rs`, `main.rs`, `supervisor.rs`)**: Made `finalize_heavy_cutover_native` clear pre-existing empty target directories, retry transient Windows file locks (20×200ms), and merge non-empty partial directories per top-level child via O(1) `fs::rename` before clearing `heavy_cutover_pending`; logged any offline finalize failure in `run_finalize_on_parent_exit` to `.paperforge/logs/heavy-cutover-finalize.log`; and relayed `PF_PROGRESS:` stderr frames from all supervised daemon jobs (`upgrade.heal`, `sync`, `ocr`).
- **Fast Cutover, Parallel Heal & 79× Faster Startup Plan (`vault_upgrade.py`, `vault_engine.py`, `control_daemon.py`, `cli.py`, `commands/upgrade.py`)**: Throttled fast-cutover migration journal writes to match full-mode cadence (eliminating O(N²) double-fsync latency); parallelized OCR atom assessment in progressive heal and `sync_ocr_catalog` with precomputed-report reuse and batched `executemany` SQLite upserts; emitted 5-phase `PF_PROGRESS:` telemetry during `upgrade --heal`; and added `paperforge upgrade --plan --fast-summary` (skipping recursive cleanup directory byte walks on startup, cutting real 1,358-paper startup plan latency from ~38s to `<0.5s`, while loading the full plan on demand in the Upgrade Modal and Storage tab).
- **Unified Install/Update-to-Ready Lifecycle UX (`setup-decision-tree.ts`, `feedback.ts`, `main.ts`, `settings.ts`, `upgrade-modal.ts`, `i18n.ts`, `paperforge-client.ts`)**: Intercepted `vault.upgrade_required` and `vault.healing_in_progress` sync rejections to refresh the upgrade plan and surface the upgrade/organization card instead of trapping users in a `Retry Sync` loop; added dedicated `heavy_cutover_pending`, `vault_healing` (with real-time phase/count progress and live elapsed ticker), and `vault_heal_pending` (one-click Resume Organization) Hero states; eliminated 3-second full Settings re-renders during runtime install; wired real `daemonCancelJob` on install cancel; guarded duplicate Upgrade Modal opens and closed-DOM awaits; and verified all 16 decision-tree states × 12 actions across EN/ZH.

---

## [2.0.28] - 2026-12-09

### Heavy-Vault Offline Cutover, Control Center UI/Status Consistency & Gated Backup Cleanup

- **Heavy-Vault Offline Cutover & Contract Parity (`vault_upgrade.py`, `query_ops.rs`, `main.rs`, `upgrade-modal.ts`, `main.ts`)**: Emitted `provenance.legacy_engine_dir` and bounded 1-level disk-side `is_heavy_cutover` (`ocr/` + `trash/` >= 50 entries) from both Python and Rust upgrade plans; added detached daemon `--finalize-on-parent-exit` / `upgrade.finalize_on_parent_exit` RPC (with `Obsidian` binary, `obsidian://` URI, and vault-boundary validation) so heavy directory renames run offline after `app:quit` + IndexedDB cache clear without triggering Obsidian watcher/LevelDB storms; and persisted `data.json` `system_dir: ".paperforge"` on startup hydration.
- **Control Center CSS Specificity & Layout Fix (`styles.css`)**: Raised `.pf-cc-nav-row` and `.pf-cc-topbar` selector specificity under `.modal-content` so module names render at full width (`minmax(156px, 210px)`) instead of 24px 1-character truncation, and added `overflow: visible` on `.pf-cc-summary` while keeping `0 !important`.
- **Status Continuity & Metric Consistency (`settings.ts`, `main.ts`, `activity-popover.ts`)**: Displayed total parsed OCR counts (`on_current + local_rebuildable`) rather than `0` when all parsed papers qualify for local upgrade; rendered an amber `待重建` (`action_required`) badge for `memory.index_stale` in Control Center Overview; coalesced cached `_refreshAllReadModels` refreshes via `_refreshGeneration` into one atomic `display()`; invalidated caches and refreshed Base snapshot + Settings/Activity Popover on terminal `embed` / `ocr` / `index` / `memory` daemon jobs; and aligned the Background Activity Popover with Settings probe status (`embedStatusText`, `ocrStatusText`, warning tones, and `allowClosed` background revalidation on open).
- **Auto-Embed Infinite Loop & State-Seq Sync (`supervisor.rs`, `embedding.py`)**: Extended `auto_embed_settled` to include `stale_papers` and removed the `stale_papers == 0` bypass in `maybe_trigger_auto_embed` so skipped `provenance_pdf_changed` papers never trigger 0-second endless embed loops; prevented unembedded papers with stale vector lineage from being double-counted in `query_vector_stale_papers`; invalidated daemon vault cache before terminal task push events; and bumped `.state-seq.json` (`reason="embed.build"`) whenever vector builds publish new or rebuilt vectors.
- **Fail-Closed Historical Backup Cleanup (`storage_backups.py`, `commands/storage.py`, `storage_report.py`, `settings.ts`)**: Added `paperforge storage backups-quarantine` and the Settings Storage `清理历史备份` action, gated by 7 fail-closed migration/DB health checks and moving `.paperforge/backups/*` + `indexes/*.bak*` recoverably into `.paperforge/trash/`.

---

## [2.0.27] - 2026-12-09

### Obsidian Review Bot `0.4.x` Compatibility & Automated Release Gate

- **Fix Obsidian Review Bot `0.4.x` `no-sample-code` AST Crash (`main.ts`)**: Declared `const baseSnapshot` as the first statement inside `registerDomEvent(document, "click", ...)` so `eslint-plugin-obsidianmd@0.4.1`'s `isSampleDomEventCall` AST guard never dereferences `undefined` on a bare `Identifier` call expression.
- **Full `eslint-plugin-obsidianmd@0.4.1` Rule Compatibility (`settings.ts`, `primitives.ts`, `pdf-annotator.ts`, `styles.css`)**: Replaced 7 `= ""` / `style.display` static style assignments with `removeProperty(...)` and CSS class toggles (`.pf-filter-hidden` / `.pf-is-hidden`), and migrated 10 nested `settings-tab/no-manual-html-headings` elements to `new Setting(...).setHeading()` or semantic `role="heading"` containers.
- **Automated Obsidian Review ESLint Gate (`scripts/verify_obsidian_review.mjs`, `ci.yml`, `publish.yml`)**: Added `npm run lint:obsidian-review` to run `eslint-plugin-obsidianmd@0.4.1` cleanly (with automatic `0.6.0`/`0.4.1` cache isolation) alongside `eslint-plugin-obsidianmd@0.6.0` and zero-`!important` CSS validation in both PR CI (`L3 — Plugin Tests`) and tag `Publish` workflows.

---

## [2.0.26] - 2026-12-09

### Obsidian Community Review Compliance & Official ESLint Gate

- **Eliminate Obsidian Review Fatal Errors (`ts_collect.cjs`, `paperforge/plugin/main.js`, `tsconfig.json`)**: Renamed `paperforge/architecture_audit/collectors/ts_collect.js` to `ts_collect.cjs` (and updated collector/test/packaging references) so TypeScript's project service does not choke on non-plugin CommonJS helpers; untracked generated `paperforge/plugin/main.js` from git (built and verified in CI/Publish workflows and attached to GitHub Releases); and added `"types": ["node"]` to root `tsconfig.json`.
- **Resolve 80 Obsidian Plugin Lint Errors (`settings.ts`, `main.ts`, views & UIKit)**: Replaced all 9 manual `h1`/`h2`/`h3` element creations in `PaperForgeSettingTab` with `new Setting(containerEl).setName(...).setHeading()` (`obsidianmd/settings-tab/no-manual-html-headings`) and replaced all 71 static `element.style.*` assignments across 11 plugin files with semantic CSS state classes or dynamic expressions (`obsidianmd/no-static-styles-assignment`).
- **Remove All 580 CSS `!important` Declarations (`paperforge/plugin/styles.css`)**: Replaced every `!important` override with clean selector specificity while preserving exact Light and Dark theme rendering (`500.1 KB`, zero bare `*` selectors, zero `transition: all`).
- **Official `eslint-plugin-obsidianmd` Integration (`eslint.config.mjs`, `package.json`, `.github/workflows/ci.yml`)**: Configured `eslint@^9.39.5` + `eslint-plugin-obsidianmd@^0.6.0` at the repository root (`npm run lint`, `npm run lint:css`) and wired both checks into CI.

---

## [2.0.25] - 2026-12-09

### Obsidian Community Plugin Submission & Build Compliance Hotfix

- **Root Build & TypeScript Project Entrypoints (`package.json`, `tsconfig.json`, `scripts/build_obsidian_plugin.mjs`)**: Added standard root `build` script (`npm run build`), root `package.json` TypeScript/Obsidian build dependencies (replacing banned `builtin-modules` with `node:module`'s `builtinModules`), and root `tsconfig.json` so Obsidian's build verification and ESLint scanner can parse and reproduce `main.js` cleanly from the repository root.
- **Manifest, Storage & Async Lint Fixes (`manifest.json`, `constants.ts`, `i18n.ts`, `settings.ts`, `dashboard.ts`, `ocr-workspace.ts`, `pdf-rich-render.ts`)**: Removed non-standard `minEngineVersion` from `manifest.json` and injected build-time `PF_MIN_ENGINE_VERSION` via `package.json` + esbuild (`resolveMinEngineVersion`); replaced `localStorage.getItem("language")` with Obsidian `getLanguage()` / `app.loadLocalStorage("language")`; removed unused eslint-disable directive; and resolved Promise-handling lint issues (`no-misused-promises`).
- **CSS Lint Cleanup (`styles.css`, `settings.ts`, `dashboard.ts`, `primitives.ts`)**: Eliminated duplicate `font-size`/`background` declarations, removed unsupported `column-gap` (`multicolumn`) and `text-indent` triggers, and replaced all 10 `:has(...)` selectors with explicit JS-toggled state classes (`.is-checked`, `.is-mode-paper`, `.is-mode-collection`, `.is-empty`, `.has-hover-end`).
- **Release Provenance Attestations (`.github/workflows/publish.yml`)**: Added `attestations: write` permission and `actions/attest-build-provenance@v4.2.2` for `paperforge/plugin/main.js`, `manifest.json`, and `styles.css`.

---

## [2.0.24] - 2026-12-08

### Desktop-Grade PDF Zoom & TOC Coordinate Jump, Obsidian Community Compliance & 4K Docs

- **Intra-Page TOC & Figure/Table Coordinate Jumping (`structure_tree.py`, `board_ops.rs`, `pdf-annotator.ts`)**: Persisted normalized `bbox_norm` on structure-tree nodes, added lazy `BlockBboxIndex` fallback in Rust `board_ops.rs` so existing papers resolve heading and figure/table coordinates with zero re-OCR, and implemented intra-page `y/x` scrolling (`28px` top margin, horizontal overflow alignment) with a non-overlapping margin pill + soft halo flash (`.pf-pdf-toc-jump-flash`).
- **Desktop-Grade PDF Zoom, Scroll & Highlights (`pdf-annotator.ts` & `styles.css`)**: Added bounded viewport canvas pre-rendering (`MAX_RENDERED_CANVASES=9`, `CANVAS_KEEP_RADIUS=4`), zero-reflow CSS transform zoom preview with synchronous cursor-anchored commit (`25%–400%`, `Ctrl+Wheel` without scroll bounce, `Shift+Wheel` horizontal pan, clickable `100%` reset), visibility-hide render queue pruning, and `mix-blend-mode: multiply` highlight layering.
- **Domain Resolution, Post-OCR Auto-Embed & Companion Polish**: Preferred live `note.domain` and non-generic domains over `"Literature"` across `paperforge-base-view.ts`, `query_ops.rs`, and `identity_resolver.py`; triggered incremental auto-embed immediately after OCR/index/rebuild in `supervisor.rs`; redesigned Collection sidebar KPIs; decluttered empty Research Memory overview slots; added `补全向量` CTA for `indexed_text_only`; distinguished local compute timeouts in `feedback.ts`; and surfaced active local model name (`potion-multilingual-128M`) in Settings Overview.
- **Obsidian Community Plugin Review Compliance**: Replaced `innerHTML` with `DOMParser` in `gallery-obsidian-shim.ts`, removed hardcoded `".obsidian"` from `native-daemon.ts`, and replaced deprecated `workspace.activeLeaf` with `getMostRecentLeaf()` in `dashboard.ts`.
- **4K Real-Obsidian Showcase & v2.0.24 Docs Sync**: Updated `README.md`, `README.en.md`, `README.zh.md` with 4 genuine `3840×2160` Obsidian captures and synced all active user, CLI, setup, troubleshooting, and upgrade guides.

---

## [2.0.23] - 2026-12-07

### Fast Model2Vec Local Embedding, OCR Version-Upgrade Engine & Typographic Heading Separation

- **Fast Model2Vec Local Embedding & ONNX Reranker**: Added `potion-multilingual-128M` (Model2Vec, 256-dim) fast local embedding provider + ONNX reranker, with 1-click model download/switch, auto-triggered incremental embedding, and cross-model shadow rebuild handling.
- **Research Memory Overview Slot**: Added a dedicated paper overview slot in Research Memory cards, replacing legacy fulltext-note overview discovery.
- **OCR Engine Versioning, Quarantine & Parallel Pipeline**: Integrated `PaperForge-ocr` v0.1.2 `engine_manifest.json` stage-version & signal-bit evaluation (`table_assoc` v2 page-aware family matching, `figure_assoc` v2 Roman numeral recovery, `semantics` v2 typographic multi-font heading separation), Rust-native upgrade scan with per-paper failure quarantine and global batch progress, and non-conflicting OCR + Embedding parallel execution.
- **Embedding Hash-Drift Closed Loop & Incremental Pre-Filter**: Synced `build_for_keys` immediately after OCR derived rebuilds, added Rust `query_vector_stale_papers` (`manifest:<KEY>.retrieval_identity` vs `lineage.derived_from`) to detect stale vectors, and pre-filtered `current_vectors` in `run_embedding_build(resume=True)` so incremental runs report and process only changed/missing papers.
- **`--structure-only` Fast Rebuild, Lazy-on-Open Upgrade & UI Control**: Added `--structure-only` mode (skips PDF image cropping when assets exist), silent lazy structure upgrade on opening older `semantics` papers (with 30-min cooldown), and a **"重新解析结构 / Reparse Structure"** button in the PDF Reader structured outline header.

---

## [2.0.22] - 2026-12-06

### Switch CSS Cascade Fix, Hold-to-Confirm Trash Purge & Dedicated Storage Tab

- **Pill Switch Fix Under Obsidian Checkbox Cascade**: Raised CSS specificity on `label.pf-kit-switch > input[type="checkbox"].pf-kit-switch-input` and locked `.pf-kit-switch-track` flex width so Obsidian's built-in checkbox sizing no longer squishes the switch track or overflows the thumb.
- **Hold-to-Confirm Trash Purge Repair**: Updated `renderHoldToConfirm` (`paperforge/plugin/src/uikit/primitives.ts`) to animate `scaleX(...)` on `.pf-kit-hold-fill` instead of fighting `inset: 0` with `width`, added `pointerdown`/`setPointerCapture` + async promise disable locking, and fixed `.pf-storage-section .pf-kit-hold-btn` CSS selectors.
- **Dedicated Top-Level Storage Tab (`存储空间`)**: Promoted Storage & Trash to a dedicated top-level Settings tab (`overview` · `module-detail` · `storage` · `appearance` · `help`) and merged `存储与迁移维护` and `重建本地索引与视图缓存` directly underneath it.
- **Zero-Cost Local OCR Repair (`ocr.incomplete` / `publish_pending_stale`) & Clarity**: Included `probe_lineage` `incomplete` papers in `ocr.rebuild_derived` (`scope='all'`) so interrupted `publish_pending_stale` artifacts actually clear, added quiet startup auto-heal for 1–5 interrupted local artifacts, eliminated the duplicate primary button and contradictory `"OCR 未完成。"` copy on `ocr.incomplete`, and surfaced the true active background operation ID instead of falsely claiming `"OCR 正在运行。"` when embedding or sync holds the lock.
- **UI Gallery-Aligned Unified Background Activity Center & 9-Page Settings Audit**: Upgraded the status bar popover (`activity-popover.ts`) into a 3-queue Activity Center (Zotero Sync, OCR, Embeddings) with determinate progress bars, global Pause All / Resume, filterable event feed (`全部` / `仅异常`), and quiet tertiary developer diagnostics.

---

## [2.0.21] - 2026-12-06

### Local ONNX OOM Prevention, Moved-Vault Trash Purge, Storage Relocation & OCR Clarity

- **Local ONNX OOM Fix & Real Error Extraction**: Disabled ONNX Runtime `enable_cpu_mem_arena` in background mode (`hw_accel.py`), reduced background batch size to `4` with automatic `batch_size=1` OOM fallback (`onnx_local.py`), and updated Rust `summarize_stderr_line` (`supervisor.rs`) to surface the underlying `ERROR:` / `bad allocation` line rather than trailing `INFO:` logs.
- **Trash Purge After Vault Copy/Rename**: Updated `list_trash` and `purge_trash_records` (`paperforge/worker/trash.py`) to resolve against the record's actual on-disk `.paperforge/trash/<stamp>/<id>` directory with fail-closed containment checks, fixing items reappearing after purge in copied vaults.
- **Settings Architecture, OCR Clarity & UIKit Alignment (`paperforge/plugin`)**: Moved the Storage & Trash lifecycle panel from Memory (Embedding) to Installation (`基础环境`), fixed `存储空间` header vertical alignment, eliminated false `"配置 PaddleOCR 密钥"` prompts on already-configured vaults, added a 3-metric OCR status summary + zero-cost local repair banner on `ocr.incomplete`, and aligned the Local Embedding toggle/cards with UIKit pill switch & hairline tokens.

---

## [2.0.20] - 2026-12-06

### Calm Local ONNX Build Management, Inline Zotero Folder Controls & Control Center UX Polish

- **Calm Auto-Embed Policy & Persistent Pause/Resume (`crates/paperforge-daemon`)**: Prevented the daemon watch loop from ambushing users with unrequested cross-model or large-backlog (`> 20` papers) local ONNX full-library rebuilds; added persistent `.auto-embed-paused` state, `embed.pause_auto` / `embed.resume_auto` IPC ops, 60s cooldown/watch cadence, and rich build progress/estimate fields in `embed.model_status`.
- **Local ONNX Build Safety & Performance (`paperforge/embedding`)**: Set `TOKENIZERS_PARALLELISM=false` before loading `tokenizers` to prevent multi-thread Rayon panics, serialized `onnx_local` embedding builds (`max_workers=1`) to eliminate `_lock` contention, tightened background CPU thread budgets, and stamped `vector_dimension` immediately in shadow `build_state`.
- **Inline Library Workbench & Control Center Polish (`paperforge/plugin`)**: Replaced nested 3-step-inside-4-step Zotero folder setup friction with inline folder selection, rescan/retry controls, and Save & Sync directly inside the Library panel; added explicit Start/Pause/Resume controls in Semantic Retrieval, Status Bar popover, and Dashboard activity strip; and widened Control Center rows to eliminate mid-word title truncation.

---

## [2.0.19] - 2026-12-05

### Local ONNX Embedding & Reranker + Standalone PaperForge-ocr v0.1.1 Integration

- **Standalone `paperforge-ocr` (`v0.1.1`) Host Integration**: Routed OCR post-processing and derived rebuilds through the clean host adapter (`paperforge/integrations/pfocr/adapter.py`), pinned the companion wheel in `ocr-engine.lock.json`, wired fail-closed companion wheel staging and installation across `publish.yml` and `runtime_installer.py` / `runtime_uv.py`, and documented the decoupled OCR architecture in `docs/ocr/paperforge-ocr-engine.md`.
- **Hardware-Adaptive Local ONNX Embedding & Opt-In Reranker**: Added `paperforge/embedding/providers/onnx_local.py`, `hw_accel.py`, `local_model_manager.py`, `local_query_worker.py`, and `paperforge/retrieval/onnx_reranker.py` supporting local `gte-multilingual-base-int8` embeddings and `bge-reranker-v2-m3-int8` cross-encoder reranking with CN mirror fast-ranking, HTTP Range resume, warm daemon query execution, and Rust daemon auto-embed watcher.
- **Local ONNX Config Parity & Obsidian Settings UX**: Aligned `local://` endpoint validation in both Python (`paperforge/config.py`) and Rust (`crates/paperforge-daemon/src/config_ops.rs`), added live 1.5s download polling and error rollback in Obsidian Settings, and verified end-to-end on live desktop Obsidian `1.15.1`.

---

## [2.0.18] - 2026-12-03

### Deep Search, Related Paper Network, Neuro-Symbolic OCR, Local Asset Upgrade & Background Maintenance

- **v2.1 Release Candidate Final Closure (FC-01 to FC-04)**: Unified persistent ONNX `numpy_geom` runtime degradation handling across `ocr_versions.is_runtime_degraded_only()` and `index_pipeline.inspect_ocr_asset_facts()` (`usable=True`, `runtime_degraded=True`); hardened `background_maintenance.py` with two-stage `ocr_rebuild` → `pending_memory_sync` settlement (retries failed SQLite/FTS5 sync without re-running OCR) and cooperative per-paper `VaultOperationLock` yield; upgraded Obsidian plugin idle maintenance to continuous 5-paper progressive batching with stall-stop and foreground preemption; and tightened `L3_exact` grounding against duplicate verbatim blocks and unverified secondary rects.

- **v2.1 Release Readiness — Real-Vault Upgrade & State Consistency (W1)**: Validated local asset upgrade on a 972-paper real vault copy (0 remote OCR/Embedding calls, 88.8% vector reuse, 0 note/annotation loss, true `noop` re-runs), fixed `index_pipeline.py` `derived_version_stale` parity with `is_derived_asset_stale()`, prevented `numpy_geom` ONNX fallback rebuild loops via `arbiter_degraded_only`, and respected `PAPERFORGE_OFFLINE=1` in `ocr_doctor(live=False)`.
- **v2.1 Release Readiness — Evidence Grounding & Citation Confidence (W2)**: Restricted `L3_exact` body grounding to verbatim or unambiguous high-alignment blocks (degrading token-overlap-only/ambiguous matches honestly to `candidate` / `L2_page`), separated verified DOI/title/`reference_item` citations from surname+year proximity mentions (`suspected_citation`) in backend relations, and added dashed amber `Suspected citation` / `疑似引用` badges and dashed edges in Obsidian's Related Papers constellation.
- **v2.1 Release Readiness — Bounded Silent Background Maintenance (W3)**: Added `paperforge/services/background_maintenance.py` and `paperforge upgrade --refresh-assets [--limit N] [--reset-backoff]` for low-priority serial local asset refresh (`VaultOperationLock` non-blocking yield, exponential failure backoff `5m → 30m → 2h → 24h`, 4-failure circuit breaker, strict zero-remote-call invariant, and post-slice `memory.build` + `bump_state_seq`), plus guarded idle triggering in the Obsidian plugin.
- **v2.1 Release Readiness — Regression Baseline & 9-Workflow Audit (W4)**: Locked permanent P1 retrieval quality/latency regression tests (`tests/unit/test_retrieval_regression_baseline.py`) and end-to-end 9-workflow release acceptance coverage (`tests/test_w4_release_workflows.py`), verified alongside read-only 972-paper search and relation benchmarks.
- **Deep Search Retrieval Engine (DS-1A / DS-1B / Gate G1–G6)**: Implemented R6 multi-channel fusion (`bm25 ∪ body_vec ∪ object_vec` with section-neutral weighting), FTS5 safe query escaping, batched OCR invalidation checks, `EvidenceResult` grounding (`L3_exact` / `L2_page` / `L1_section` / `L0_unresolved`), parameter matching + `--offset` pagination, and CLI / Rust Daemon / MCP parity.
- **Deep Search Evidence List & Split Reading UI (DS-2)**: Added structured evidence cards with localization-tier badges, channel/scope filters, transient PDF `L3_exact` focus highlights, and side-by-side split reading actions in Obsidian.
- **Related Paper Network & Bridge Evidence (DS-3)**: Added zero-new-table centroid k-NN + closed-set `reference_item` intra-vault citation discovery + layered `bridge_evidence` (`citation_context` first, IMRaD diversity), the 15th MCP tool `paperforge_related` (`paperforge related` CLI), and an interactive Obsidian **Temporal-Semantic Constellation** SVG graph (chronological X-axis, cubic Bézier curves, directional citation markers, and Focus Mode).
- **Unified Local Asset Refresh (DS-4)**: Unified `is_derived_asset_stale` freshness detection across `ocr_pipeline_version`, `structure_version`, `renderer_version`, and Arbiter identity (`EXPECTED_STRUCTURE_VERSION` bumped to `2.2.0`), made `ocr.rebuild_derived` (`scope="all"`) stale-first, bounded-parallel, and resumable with automatic `memory.build` follow-up (`follow="auto"`) and per-unit vector reuse, and added a calm **Local Asset Upgrade Card** in Obsidian Settings → OCR (`零 OCR 费用 · 支持断点续跑 · 向量自动复用`).
- **OCR Reference Boundary Root-Cause Fix**: Tightened over-broad `reference_numeric_dot` / `reference_numeric_parenthesis` markers in `ocr_signatures.py`, protected non-reference roles in `ocr_document.py`, and unlocked `ocr_arbiter.py` Pass 1B (`seam1_role` MLP + 1D Viterbi) for reference boundary adjudication.
- OCR no longer saves full-page images for ordinary PDF-backed processing by default. Figure and table crops still work, fallback page images are retained when needed, and existing page files are not automatically deleted. Set `PAPERFORGE_KEEP_PAGE_IMAGES=1` to keep full-page images for debugging.
- For existing libraries, the upgrade maintenance screen offers legacy OCR page images for quarantine only after verifying that the original PDF can reproduce their pixels. Starting the scan does not move files; quarantined images can be restored from trash.
- MCP evidence retrieval now honors `paper` in both native and Python retrieval, so a single-paper query never falls back to library-wide results.
- Confirming a scoped index job no longer starts a second full-library preview, and the task strip shows one index job with its current stage instead of separate sync and OCR entries.
- Index jobs update the open Base and Companion sidebar from published assets without starting a Zotero sync. Manual sync and syncing after Zotero changes still work as before.
- Added `paperforge storage` (`report`, `compact`, `cache-quarantine`, `trash-purge`, `trash-restore`) and an integrated UIKit Storage & Trash section in Settings (`Modules → Embedding & Retrieval`) with live progress bars, 4-bucket storage breakdown, paper readiness badges (including un-OCR'd and missing-PDF states), safe `VACUUM INTO` SQLite compaction with automatic trash backup, and a minimalist Trash manager (category filter, per-item restore/delete, hold-to-confirm empty).
- Unified local PDF fallback page rendering to `.png` (reserving `.jpg` strictly for provider downloads), unlocked safe quarantine of coexisting `.png` page caches alongside `.jpg`, and accelerated page-cache scanning by ~13× via bounded multi-worker raster verification and raw-byte reference prefiltering.
- Added durable SQLite projection reconciliation (`memory/reconcile.py` + Rust Board `projection_stale` detection), fixed sectionless document structure trees missing page-qualified `own_block_ids` / `block_id == 0`, and eliminated full-library preflight scans on `action describe index.run`.

---

## [2.0.17] - 2026-11-30

### Unified Index Pipeline, Native Rust Paper Board, Asset-Validity Contract & BYOK Authorization

- **Unified `index` pipeline (`services/index_pipeline.py`, `commands/index`, `actions/registry.py`)**: OCR, Memory and Embedding now run as one incremental, non-destructive `index.run` with a dry-run plan (`paperforge index --dry-run`) that discloses the exact upload scope, provider and model, and an execution that must be bound to that plan via `--confirm --plan-token`. Per-paper outcomes use a seven-state settlement (`succeeded` / `already_current` / `partial` / `blocked` / `failed` / `cancelled` / `not_started`) derived from verified on-disk and database assets, never from a runner's exit code.
- **Native Rust Paper Board and read path (`board_ops.rs`, `query_ops.rs`, `supervisor.rs`)**: Paper Board, Pull-by-ID, BM25 retrieval and the Base snapshot are served natively. On a 972-paper library the Base snapshot returns in ~370 ms cold (was ~11 s / 3.9 GB read) and ~23 ms warm, using a persistent out-of-vault stat cache, a read-only parallel probe and a background PDF verifier that never writes into the vault.
- **Asset-validity contract (`worker/ocr_rebuild.py`, `pdf_grounding.py`, `local_read.py`, `reader_gate.py`)**: A replaced PDF invalidates old OCR assets, vectors are only trusted with verified lineage, and corrupt or missing derived files can be rebuilt locally from intact raw OCR (including `json/result.json`-only papers) at zero OCR cost.
- **BYOK onboarding and authorization**: Four-step provider setup for OCR and embedding, credentials only in the OS keyring, an OS-level file lock across entry points, and fail-closed upload disclosure.
- **Honest status reporting**: `index` now surfaces per-stage failure reasons (for example a missing PDF file) in `stages[...]` and the top-level message; an embedding run that exits cleanly without verified vectors is reported as failed; a recorded-but-absent PDF is reported as `no_pdf` (with `pdf_file_missing`) in both Base and the plan instead of promising an OCR upload; PyMuPDF is imported as `pymupdf` so its deprecation warning can no longer corrupt `--json` or MCP output.
- **Caption-only and empty papers**: Papers whose only embeddable content is figure/table captions count as `indexed` once embedded; papers with no body and no object units are a terminal text-only state and are never retried or uploaded. A papers-scoped embed on an empty vector table no longer forces a full rebuild (model, endpoint, dimension and legacy-identity changes still do).

---

## [2.0.16] - 2026-11-29

### Deterministic PDF Evidence Engine, On-Demand PDF Vision, Hover/Margin/Visual Annotations & Heavy-Vault Deferred Cutover

- **Heavy-Vault Cutover & UI Polish (`storage_migration.py`, `vault_engine.py`, `vault_upgrade.py`, `query_ops.rs`, `upgrade-modal.ts`, `main.ts`, `base_views.py`, `styles.css`)**: Added `--defer-heavy-dirs` + Rust `finalize_heavy_cutover_native` + vault-scoped IndexedDB reload to eliminate Windows UI freezes when migrating GB-scale OCR caches; stripped trailing empty lines from generated `.base` views; fixed multi-line button label clipping on Control Center explore & setup choice cards; aligned `_hydrateConfigMirrors()` for Zotero settings sync.
- **Two-Column PDF Selection & Fast Opening (`pdf-selection-engine.ts`, `pdf-annotator.ts`, `query_ops.rs`)**: Replaced custom XY-cut text selection with Stream-First + Surgical De-Interleave + Zotero-style `pointRectDist` hit testing (zero DOM text-span bottlenecks, zero right-column leak); added native Rust `annotations pdf-info / list` fast paths and concurrent `loadPdfJs()` / `getTextContent()`.
- **Windows Chinese UTF-8 Stdio Fix (`platform.rs`, `supervisor.rs`, `cli.py`, `core/io.py`, `annotations.py`, `memory_card.py`, `project_log.py`, `reading_log.py`)**: Propagated `PYTHONUTF8=1` and `PYTHONIOENCODING=utf-8` from Rust daemon worker spawners, reconfigured Python CLI stdio streams to UTF-8, and standardized `--input -` decoding via `read_stdin_utf8()` to prevent CP936/GBK mojibake.
- **Deterministic Evidence Verification Engine & Anchored Reading (`pdf_grounding.py`, `annotations_service.py`, `commands/read.py`, `pdf_vision.py`, `commands/view_pdf.py`, `mcp.rs`)**: Added `anchor_id` block grounding, `dry_run` pre-verification and `strict` non-guessing mode (returning `exact` / `ambiguous` + `candidates` / `unmatched` without drawing unverified highlights), bidirectional `linked_anchors` cross-section linking, vnext `matched_assets`/`table_number`/`asset_bbox` & per-page numeric `block_id` disambiguation, lightweight `[p.N·anchor_id]` output for `read --anchors`, and on-demand visual inspection via `paperforge view-pdf` and MCP `paperforge_view_pdf`.
- **Interactive PDF Reader UX, Inline SVG/Mermaid & Skill Workflow Alignment (`pdf-annotator.ts`, `pdf-rich-render.ts`, `paperforge-client.ts`, `annotate-paper-pdf.md`, `deep-analyze-paper.md`, `mcp.rs`)**: Added 150ms hover callouts beside highlights, toggleable margin rail cards, whole-card click-to-jump with overlay pulse, clickable cross-section `linked_anchors` chips, distinct `Source verified` vs `AI · Unreviewed` status badges, sanitized inline SVG/Mermaid visual cards (`kind="visual"` / `visual_placement="inline"`) with zoom lightbox, and Goal-Driven + 3-Pass PDF Deep-Read workflows.

---

## [2.0.15] - 2026-11-29

### Migration Overlap Self-Healing, Daemon Barrier Reaping & Diverse-User Resilience

- **Zero-`shutil.move` Atomic Migration & Overlap Self-Healing (`core/fs_safe.py`, `storage_migration.py`, `vault_upgrade.py`, `trash.py`, `vault_engine.py`, `asset_index.py`, `memory/db.py`)**: Replaced directory `shutil.move()` calls across migration, trash/quarantine, domain moves, and corrupt DB quarantine with pure `os.rename` (`try_atomic_dir_rename`, `_move_file_safe`, `move_to_trash_atomic`), eliminating Windows `copytree` self-nesting (`indexes/indexes`); added `_flatten_nested_self_dir` self-healing (even when `legacy_pf` was already pruned) plus Rich-Wins SQLite arbitration, JSONL union merging, and `_prune_empty_legacy_tree` safe cleanup.
- **Rust ControlDaemon Barrier Reaping & Provenance Parity (`supervisor.rs`, `query_ops.rs`, `vault_upgrade.py`)**: Updated `acquire_exclusive_barrier` to track and reap vault-scoped `delegated_pids` and suppress pre-cutover `write_heartbeat` races; aligned Python `detect_vault_provenance` and Rust `handle_zero_python_upgrade_plan` so preserved user notes inside `System/PaperForge` never re-trigger infinite upgrade loops.
- **Read-Only, Multi-Root, Low-Temp-Space & Rollback Hardening (`core/io.py`, `zotero_sqlite.py`, `query_ops.rs`, `vault_upgrade.py`)**: Cleared DOS/POSIX read-only attributes during cutover, atomic replacement (`_atomic_replace_with_retry`), and stale Zotero export pruning; added `zdir.parent()` fallback for Zotero SQLite snapshots when system `TEMP` lacks disk space; migrated dual legacy roots (`System` + `99_System`) together; fixed same-drive `fast_cutover` disk-headroom overestimation; made pre-flight backup dirs strictly unique and shielded rollback target selection from secondary `.paperforge` repair snapshots.
- **Plugin Settings Hydration & Defensive Modal (`main.ts`, `upgrade-modal.ts`)**: Synchronized `settings.system_dir = ".paperforge"`, `saveSettings()`, `_hydrateConfigMirrors()`, and background read-model refreshes after cutover, and guarded `PaperForgeUpgradeModal` against partial plan payloads.
- **Static & Multi-Step Fuzz Verification Gates (`backend_audit.py`, `test_migration_multi_step_journeys.py`, `test_migration_stateful_fuzz.py`, `migration_fuzz_harness.py`, `installation-navigation.test.ts`)**: Added PBAF `S15_unsafe_shutil_move` gate (`15` static gates total), 11 multi-step integration journeys + 3-seed PR smoke fuzzer, L6 20-seed × 14-step Chaos stateful fuzzer + subprocess pull-the-plug drill, and frontend double-click/retry fuzz coverage.

---

## [2.0.14] - 2026-11-28

### Veteran Upgrade UX & Latency Hardening (Desktop Acceptance Fixes)

- **Decoupled Foundation Probe (`settings.ts`)**: Separated fast `probe("installation")` (~1s) from full-vault `probeAll()`, ensuring slow or interrupted full-vault lineage scans no longer stall or falsely overwrite Foundation's ready badge with `installation.invalid_response`.
- **Unified Veteran Upgrade Entry Points (`settings.ts`, `upgrade-modal.ts`, `i18n.ts`, `styles.css`)**: Redirected unmigrated veteran Settings → Library configuration actions (`_startSetupJourney(2)` / Change Zotero Dir) and pre-upgrade maintenance panels directly to `openUpgradeModal()`, preventing first-time wizard scope conflicts on legacy vaults.
- **True ~3s Fast Cutover + Staged Modal Progress Bar (`vault_upgrade.py`, `upgrade-modal.ts`, `main.ts`)**: Deferred heavy synchronous `ensure_vault_reconciled` to background `upgrade.heal`, bounded `post_check` payloads, eliminated post-cutover modal-close await stalls, and added a 3-stage progress bar + elapsed timer inside `PaperForgeUpgradeModal`.
- **Quarantine-Only Residual Cleanup & Windows Lock Resilience (`cli.py`, `commands/upgrade.py`, `vault_upgrade.py`, `storage_migration.py`, `paperforge-client.ts`)**: Added `--quarantine-only` so residual cleanup never silently invokes storage cutover (`fastCutover`), replaced whole-file `read_bytes()` comparisons on GB-scale `paperforge.db` with streaming 1 MiB SHA-256 comparison, and added Windows `PermissionError`/`WinError 32` move retries.

---

## [2.0.13] - 2026-11-28

### Lifecycle Contract Final Closure: Backend Sync Authorization, Atomic Veteran Cutover & Recovery

- **Authoritative Backend Sync & Zotero Scope Gates (`errors.py`, `zotero_sqlite.py`, `sync_service.py`, `commands/sync.py`, `cli.py`, `probes/library.py`, `mcp.rs`)**: Eliminated implicit full-library sync on empty/unset `zotero_selected_collections` (`["*"]` or `--all-collections` is now required; `""`/`[]`/`null` fails closed with `zotero.scope_required`, unknown/expired keys fail closed with `zotero.scope_invalid`), enforced zero-write veteran vault rejection (`vault.upgrade_required` / `vault.state_unknown` / `vault.healing_in_progress` / `operation.conflict`) at `SyncService` and native MCP in-place self-heal boundaries, and coordinated concurrent sync/cutover/heal/rollback via re-entrant cross-process `VaultOperationLock`.
- **Atomic Veteran Cutover + Pre-Snapshot Zotero Commit + Restart Recovery (`vault_upgrade.py`, `vault_engine.py`, `commands/upgrade.py`, `upgrade-modal.ts`, `paperforge-client.ts`)**: Captured untouched pre-upgrade `paperforge.json` and `data.json` snapshots before writing `--zotero-source-mode` / `--zotero-selected-collections` / `--zotero-data-dir` atomically inside `execute_vault_upgrade()` prior to stamping `.paperforge/vault-manifest.json` (`heal_pending`, `post_upgrade_sync_pending`), prevented crash-before-manifest runs from running `ensure_vault_reconciled`, and preserved all post-cutover user note edits and `annotations.jsonl` across `--rollback`.
- **Veteran Upgrade UX, BBT→SQLite Folder Picker, Daemon Disconnect & Settings Layout (`main.ts`, `settings.ts`, `setup-decision-tree.ts`, `node-transport.ts`, `zotero-import-scope.ts`, `styles.css`, `i18n.ts`)**: Added `daemon.disconnected` handling and bidirectional `reconcileDaemonJobs()` (eliminating stale sync progress cards after daemon hot-swap), added fail-closed `_autoSync` guards for unmigrated legacy layouts and `heal_pending`, isolated `upgrade.heal` completion events by vault path, added `legacy_vault_deferred` and `zotero_scope_required` decision tree states plus in-modal BBT→SQLite folder preselection, and fixed cramped `.vertical-tab-content.pf-settings-scope` layout width in Obsidian Settings.

---

## [2.0.12] - 2026-11-28

### PBAF v2.1 Hardening, Selective FTS5 Integrity, Cross-OS Desktop CI & Release Gates (#438)

- **Selective `body_units_fts` Contract & Same-Rowid Content Parity (`db.py`, `schema.py`, `prune.py`, `gateway.py`, `search.py`, `backend_audit.py`)**: Replaced unsafe native FTS5 `'rebuild'` on selective external-content `body_units_fts` with `delete-all` + `WHERE indexable = 1` rebuilds, added `bu.indexable = 1` defense-in-depth guards on retrieval queries, upgraded PBAF `D5` to inspect `body_units_fts_docsize`, orphaned rowids, and boundary rowid-bound `MATCH` probes, and healed silent same-rowid text drift without schema bumps.
- **macOS & Linux Active `PATH` Precedence (`node-transport.ts`)**: Appended system/fallback Python and toolchain directories after the host `PATH` (with deduplication) instead of shadowing active virtualenvs / CI / Homebrew toolchains on macOS and Linux.
- **Zotero Folder-First Scope Guardrail & PDF Runtime Budgets (`zotero-import-scope.ts`, `perf-pdf-runtime.test.ts`, `ci.yml`, `publish.yml`)**: Prompted folder selection before importing collections, capped overlapping collection `item_count` sums cleanly against `totalPapers`, and enforced `PF_PERF_ENFORCE_BUDGETS=1` in both CI (`L3`) and Release Gate 2.
- **Atomic Draft-First Publishing & Cross-OS Release Verification (`ci-chaos.yml`, `ci-cross-os-desktop.yml`, `publish.yml`)**: Gated release publishing on 4-cell L6 Chaos (Windows/macOS/Linux py3.11 + Ubuntu py3.12) and macOS/Linux real Obsidian `H1`/`H2` + POSIX CLI signal-stop verification, and switched GitHub Release uploads to `--draft` with unified exact-asset-set and remote SHA-256 byte verification before publishing.

---

## [2.0.11] - 2026-11-27

### Express Setup Auto-Chain, Safe Base Note Opening & External PDF Property Fix

- **Express Setup Daemon Hot-Swap Continuity & Honest CTA States (`main.ts`, `settings.ts`, `i18n.ts`)**: Distinguished `job.status === "cancelled"` from `"failed"` in `onDaemonRuntimeJobFinished`, preserved `_autoContinueSetupAfterInstall` and seamlessly resumed installation when the native daemon cancels an old runtime job during binary hot-swap (`onDaemonSwapFinished`), cleared stale failure banners on retry, and updated Express Setup's footer CTA button label and disabled state dynamically across daemon swap, runtime install (`1/5–5/5`), configuration, and Zotero import.
- **SQLite `workspace_registry` Sync & Stale-Row Guard (`sync_service.py`, `query_ops.rs`)**: Updated `paperforge.db::workspace_registry` during `sync` and self-healed stale rows during fast-path preflight; guarded `base-snapshot` so non-existent stale `workspace_registry` paths (`Resources/Literature/Literature/...`) yield to valid on-disk `formal-library.json` note paths and domain labels.
- **Safe Base Note Opening & External `pdf_path` Property Links (`paperforge-base-view.ts`, `main.ts`)**: Anchored Base table rows to Obsidian's live `entry.file.path`, opened notes via `leaf.openFile(TFile)` with `zotero_key` fallback (eliminating `openLinkText` creation of 0-byte phantom notes), and intercepted clicks on external OS `pdf_path` wikilinks in Properties to open PaperForge's built-in PDF viewer cleanly instead of triggering Obsidian's filename character error.

---

## [2.0.10] - 2026-11-27

### Base Snapshot PDF Flag Fix & Live Backend-to-Frontend Progress Visibility

- **Zero-Python Base Snapshot PDF Fix (`query_ops.rs`, `paperforge-base-view.ts`)**: Populated `base-snapshot` rows from SQLite `workspace_registry` whenever the `papers` table exists but has not yet been built by `memory.build`, preserving `has_pdf` flags from the canonical index and note frontmatter (`note.has_pdf`) instead of falling back to 0 rows and false missing-PDF banners.
- **End-to-End Live Step Telemetry & 1s Elapsed Heartbeat (`sync_service.py`, `supervisor.rs`, `feedback.ts`, `main.ts`, `settings.ts`, `setup-decision-tree.ts`)**: Streamed out-of-band `PF_PROGRESS:` step phases on `stderr` during Python `sync` and relayed throttled `task.updated` events through Rust daemon `cli.run` without altering JSON `stdout`; rendered determinate/indeterminate progress bars, localized current steps (`1/5`–`5/5`), and live elapsed counters across the Overview Hero Card, bottom Status Bar, and Status Popover.
- **Sync State & Follow-up Toast Clarity (`next-actions-bridge.ts`, `setup-decision-tree.ts`, `settings.ts`, `main.ts`)**: Distinguished `library_syncing` and `library_sync_needed` (`library.index_stale`) from genuine `library_sync_error` failures, guarded `_runManualSync` against duplicate launches, suppressed repetitive `"follow-up actions require review"` popup stacking during auto-sync and routine `ocr.run` queues, and surfaced background daemon/runtime auto-update start and completion notices.

---

## [2.0.9] - 2026-11-27

### Single-Owner Runtime Installer & Daemon Coalescing

- **Single-Owner Runtime Install/Update Orchestration**: Routed Obsidian Settings install/update/repair actions through the Rust daemon's coalesced `job.submit` (`runtime.*`) queue whenever native daemon RPC is available, attaching cleanly to in-progress background runtime updates and forwarding explicit proxy URL and CN mirror preferences into `runtime_ops` (`settings.ts`, `paperforge-client.ts`, `node-transport.ts`, `supervisor.rs`, `runtime_ops.rs`, `main.rs`).
- **Dead-PID Lock Reclamation**: Upgraded `install_lock` in `paperforge/runtime_installer.py` to probe lock-holder PID liveness (`OpenProcess` on Windows, `os.kill(pid, 0)` on POSIX) and immediately reclaim stale locks left by dead processes instead of blocking for `LOCK_STALE_SECONDS`.
- **Run-Offset Log Polling & Accurate Attribution**: Sliced `installer.log` reads from the active run's byte offset in `settings.ts`, kept polling active through transient concurrent lock contention until `runtime_ready` or a terminal outcome arrives, separated step execution errors from launcher spawn errors (`runtime_install_step_failed` vs `runtime_installer_failed`), and wired terminal daemon `runtime.*` push events directly to `onDaemonRuntimeJobFinished`.
- **Activity Drawer Runtime Task Classification**: Classified daemon `runtime.*` jobs as `kind: "runtime"` with localized runtime updating labels instead of mislabeling them as library sync (`main.ts`, `i18n.ts`).

---

## [2.0.8] - 2026-11-27

### Onboarding, System Proxy & Host Lifecycle Hardening

- **System Proxy Inheritance & Cross-Language Parity**: Added Electron `session.resolveProxy()` + Windows Registry + macOS `scutil --proxy` detection (`system-proxy.ts`) inherited into managed runtime, daemon, and Python child environments with explicit override priority and Obsidian `requestUrl` adapter support; unified `NO_PROXY`, primary `DIRECT`, and `SOCKS4` semantics across TypeScript and Rust (`runtime_ops.rs`).
- **Zero-Network Daemon Startup & Bounded Fetches**: Restored the 12-hour SHA-256 checksum TTL fast path when Obsidian's `requestUrl` fetcher is enabled (`useRemoteTtl: true`) and bounded `createObsidianRequestFetcher` requests with 15s (10s `checksums.txt`) timeouts (`native-daemon.ts`).
- **Fresh Vault Manifest, Python Daemon Fallback & Companion Tab Reveal**: Stamped `.paperforge/vault-manifest.json` (`layout_version: 2`) on clean `.paperforge` setups without masking legacy vaults (`vault_engine.py`, `setup/plan.py`), surfaced setup manifest write warnings and a `vault.manifest_missing` probe diagnostic notice (`probes/library.py`), guarded Python stdio daemon engine-cache refreshes so unconfigured and veteran v1 vaults serve `probe`/`upgrade --plan` cleanly when the native Rust daemon is absent (`commands/daemon.py`), and preserved pending paper leaf resolution when revealing a hidden Companion tab (`dashboard.ts`).
- **Large-Library Sync Speedup & Timeout Hardening**: Switched bulk `build_index` journal metric enrichment to offline-first zero-HTTP resolution (`allow_network=False`), added mtime-cached local `zoterostyle.json` lookup, bundled CC0 OpenAlex seed hits during offline sync, and per-vault negative memoization (`journal_metrics.py`), pre-indexed workspace directories in O(1) to eliminate O(N²) directory globs (`asset_index.py`), removed discarded per-paper work in deprecated `run_selection_sync` (`worker/sync.py`), raised `client.sync()` RPC timeout to 300s (`paperforge-client.ts`), and clarified sync failure guidance in bilingual Settings UI (`i18n.ts`).
- **PDF Path Resolution & Viewer Fixes**: Preserved `att_key` on nested/backslash `storage:` paths and fell back to the first `.pdf` inside `storage/<KEY>` on filename mismatches (`zotero_sqlite.py`, `pdf_resolver.py`), added Zotero profile matching for `extensions.zotero.baseAttachmentPath` and `attachments:` handling across SQLite/BBT/resolver/PDF viewer (`bbt.py`, `zotero_paths.py`, `annotations_service.py`), honored v2 `vault_config.zotero_data_dir` and `.paperforge/Zotero` junctions in `resolve_source_pdf` and wikilink generation, and passed vault `zotero_dir` in `local_read._resolve_canonical_pdf`.
- **Real-Obsidian H2 Lifecycle Matrix & CI Speedup**: Added real-Obsidian Settings, Migration & Post-Install Operational Closed-Loop E2E coverage (`S1–S10` in `settings-lifecycle.e2e.ts`), isolated local `HOME`/`USERPROFILE` alongside `PAPERFORGE_HOME` (`wdio.conf.mts`), sharded `L1b` into 4 parallel workers, and added Rust Cargo caching.

---

## [2.0.7] - 2026-11-26

### Release Qualification & Hardening

- **Native MCP & Agent Skill Hub (`paperforge-daemon`)**: Added native Rust MCP server (`--mcp`) with 7 tools, `agent-brief`, `agent-onboarding`, `mcp-config`, `mcp-install`, `mcp-check`, and `skill-sync-all`. Hardened MCP vault pinning, argument validation, `--` positional separators, `exclusive_barrier` serialization across `cli.run` and mutating MCP tools, binary path/SHA-256/anti-downgrade verification in `maybe_reexec_latest_binary`, Windows Job Object reaping for reexec/runtime subprocesses, skill containment checks, and corrupt DB / `tier0_truth_intact` / `base-snapshot` parity.
- **Runtime Installer & Supply-Chain Security**: Enforced authoritative GitHub Release `checksums.txt` SHA-256 + ZIP integrity validation for wheel downloads (`runtime_ops.rs` and `runtime_uv.py`), removed `--trusted-host` TLS bypasses, and added secret redaction in `installer.log`.
- **OCR, Retrieval, Memory & Annotations**: Added CJK LIKE fallback for FTS5 metadata/content search, loaded `sqlite-vec` during paper vector deletion (`delete_paper_vectors_in_conn`), purged deleted keys from `workspace_registry`/`ocr_catalog`/`lineage`/`paper_memory_history`, made `agent_apply_annotations` two-phase atomic on `replace_lens`, added `--domain` filtering to `retrieve` and `done_incomplete` to `search`, fixed `ocr rebuild` `PFError` lookup, fixed `ocr --json run` stdout purity, treated truncated NDJSON OCR results as retryable, aligned dashboard/maintenance statuses, allowed `x0=0`/`y0=0` object crop bboxes, and preserved resumable `.db.build` candidates in `probe_memory`.
- **Data Safety, Migration & Zotero Sync**: Hardened vault upgrade per-file verification, rollback, Zotero sync fingerprint/backup handling, and trash boundary checks.
- **Obsidian Plugin & UIKit**: Added UIKit foundation, Quick Switcher, Unified Command Palette, Citation Inserter, and UI Gallery; fixed `paperforge-build-embeddings` action/scope/confirmation contract, virtual scroll freeze, layout-change listener leaks, shift-select, deep-link handling, inline rollback, CSS scoping, and bilingual i18n parity.
- **CI, Packaging & Docs**: Hardened `.github/workflows/publish.yml` and CI workflows with `SOURCE_DATE_EPOCH` deterministic wheel/sdist builds, cleaned `pyproject.toml` wheel excludes/package-data, synchronized `ci-shards.json`, and reconciled 2.0.x documentation and technical reference.

---

## [2.0.6] - 2026-11-24

### Performance & Reliability

- Deferred startup `configList` and background probes out of `onload()` onto `onLayoutReady()` idle (`deferred.ts`), reducing Obsidian startup overhead to milliseconds and avoiding concurrent Python process bursts.
- Added async `stat()` fingerprint gating on `zotero.sqlite` / `-wal` prior to background auto-sync (`0%` idle CPU and zero Python spawns when Zotero has not changed).
- Switched native daemon SHA-256 integrity checks to async streaming with a 12-hour healthy local cache.
- Fixed Settings tab re-probing and DOM rebuilds while closed (now marks dirty and refreshes on open).
- Fixed Companion sidebar listener leaks by calling `offref()` properly on `active-leaf-change` and `vault.modify` during close.
- Disabled high-GPU Liquid Glass blur by default (zero-blur solid high-performance mode, toggleable in Appearance), and removed global `.modal:has(...)` selectors and redundant Base re-renders.

---

## [2.0.5] - 2026-11-24

### Changed

- Rebuilt Settings into 4 focused pages (`Overview`, `Modules`, `Appearance`, `Help`): Overview shows a single Decision-Tree Hero Card plus 5 compact status rows; Appearance holds theme/density/motion controls; storage maintenance/rollback moved under `Modules → Installation`.
- Optimized Base Literature Workbench (`PaperForgeBasesView`): O(1) path index, SVG icon template cache, 80-row chunked streaming render, local checkbox refresh without full table rebuilds, CSS `content-visibility` isolation, fixed `<colgroup>` proportions, and frameless semantic `<a>` title links.

---

## [2.0.4] - 2026-11-24

### Added

- Deterministic 10-state Setup, Upgrade & Readiness Decision Tree (`setup-decision-tree.ts`), surfacing one clear primary card and next action across `engine_updating`, `engine_quarantined`, `checking`, `engine_version_mismatch`, `engine_not_installed`, `engine_probe_failed`, `legacy_vault_upgrade`, `zotero_not_configured`, `library_sync_error`, and `ready`.
- Collapsed release notes banner into a compact header pill next to the version badge.
- Zero-Python upgrade detection supporting custom `system_dir` paths in `paperforge.json`.

### Fixed

- Resolved race condition during cross-version Rust daemon hot-swap vs initial auto-sync / upgrade checks (startup waits for hot-swap and transport retries once transparently).
- Fixed installed legacy engines being misclassified as "Step 1 not installed" when a probe fails, and improved legacy API key migration error guidance.

---

## [2.0.3] - 2026-11-23

### Changed

- Unified 3-layer interaction feedback contract (`feedback.ts`): transient notices for quick confirmations, inline actionable cards for persistent issues (Windows Defender exclusion path copy, background sync retry, orphan cleanup, release notes), and plain-language translation of Python tracebacks, HTTP 401/429/404, Zotero locks, and timeouts.
- Achieved 100% EN/ZH bilingual dictionary coverage (`1386/1386` keys) across plugin UI and Rust daemon notifications.
- Eliminated duplicate failure/completion notices on streaming tasks, aligned `queued` task tracking, and unified `nopdf` handling across Dashboard and funnels.

---

## [2.0.2] - 2026-11-22

### Added

- True 1-click Express Onboarding (`_renderExpressSetup` + `domain-preview.ts`): automatically chains engine deployment, configuration, and initial Zotero sync in one action, with live A/B `domain_mode` folder preview.
- Multi-mirror resilience for university/hospital networks (10s connect timeout, GitHub mirror fallback, CN PyPI/Python mirrors, and inline 1-line proxy retry).
- Base Workbench missing-local-PDF diagnostic bar, free OCR/embedding API key links, and native Rust daemon SHA-256 self-healing + antivirus quarantine warning.

### Fixed

- Fixed valid empty SQLite `papers` tables (0 rows) mistakenly falling back to stale `formal-library.json`.
- Fixed macOS `kqueue` orphan reaper child exit status collection.
- Added `checksums.txt` asset verification gate to the release workflow.

---

## [2.0.1] - 2026-11-22

### Added

- Content-addressed versioned Rust daemon binary deployment (`.daemon-meta.json` + SHA-256) preventing Windows in-use binary replacement races.
- macOS kernel-level `kqueue` (`EVFILT_PROC` / `NOTE_EXIT`) zero-polling orphan reaper matching Windows Job Objects and Linux `PR_SET_PDEATHSIG`.
- Direct Zotero SQLite read-only Online Backup API snapshots (`zotero.sqlite` without tearing during Zotero writes).

### Fixed

- Consolidated `memory-card base-snapshot` onto SQLite SSOT (`has_pdf`, `do_ocr`, `analyze`, `collections_json`, no resurrection from stale JSON).
- Added SQLite single-key fallback in `engine.resolve_key` beyond the 2048-entry in-memory cache.
- Distinguished `completed` / `partial_success` / `failed` in directory migration and cleanup, and hid unwired bulk restore buttons in version history.

---

## [2.0.0] - 2026-11-18

### Breaking / Migration

- Consolidated Base workbench views into a single `"Literature Hub"` table (`paperforge-table` `BasesView`), removing preset multi-panel workflow splits (`控制面板` / `待 OCR` / `待深度阅读` / `Redo OCR`).
- Extended sidecar PDF annotation SQLite schema (`style_json`) to support freehand ink, geometric shapes, and page textboxes.
- Migrated default internal storage to hidden `.paperforge/` layout (`paperforge migrate-storage` & `paperforge upgrade --apply --fast-cutover` O(1) `<3s` cutover from `System/PaperForge/`), and moved vector search from ChromaDB to SQLite `sqlite-vec` (`vec0`).

### Added

- **AsterLab Visual System & Thin-Client UI**: warm neutral AsterLab palette (`pf-theme-asterlab`) and Obsidian theme bridge (`pf-theme-obsidian`), checkbox + `Shift` range selection in Base view with contextual bulk action bar, and removal of emoji clutter / redundant status pills.
- **Non-Destructive Sidecar PDF Annotator (`PaperForgePdfView`)**: built on Obsidian `loadPdfJs()`, `<workspace>/annotations.jsonl` + SQLite `paper_annotations`, Apple Preview dual-layer markup bar (highlights, underlines, strikethroughs, rectangular crop screenshots `<KEY>_ann_*.jpg`, ink, shapes, textboxes, sticky notes), Human vs Agent dual-layer filtering, 3-stage PDF grounding (`pdf_grounding.py`), `provenance_status` SHA-256 verification, and 1-click promotion to verified `reading-log` entries without modifying source PDF bytes.
- **Living Paper Memory Cards**: 5-facet evolving cognitive cards (`paper_memory_cards` + `paper_memory_history`, `<workspace>/ai/memory-card.json`, `paperforge memory-card <get|refine|history|clear>`) surfaced in Companion and `paper-context`.
- **Hybrid Retrieval & Diagnostics**: full RRF union across FTS5 BM25, `vec_body`, and `vec_objects` (`retrieve --deep` falls back cleanly to BM25 without vectors), strictly read-only `paperforge inspect <query> --json` (`?mode=ro` 6-stage pipeline diagnosis), pluggable OCR inbound provider protocol (`resolve_ocr_provider`), and `.state-seq.json` live Obsidian sync.
- **Security & Robustness**: OS Keyring secret authority (`paperforge auth`), Research Record exact-text source verification, sanitized OCR diagnostic issue drafts, and CI static/module-graph/architecture gates.

### Fixed

- Hardened Windows/CN onboarding, protected user-authored `reading-log.md` and custom YAML frontmatter, hid internal machine `fulltext.md` from normal user surfaces (available read-only via `annotations fulltext-preview`), pinned `pymupdf<2`, improved OCR V3 figure suffix/reservation/inner-text merge invariants, and resolved numerous streaming/transport/probe edge cases.

---

## [1.5.9] - 2026-06-17

### OCR Tail Rendering Fixes

- `_reorder_tail_run`: Added `skip_section_grouping` parameter for tail pages with reference items but no explicit "References" heading. These pages now emit blocks in column-sorted order with refs grouped at end, preserving natural reading order.
- `_order_tail_blocks`: Per-page detection of ref heading presence to activate the new path.
- `_normalize_backmatter_roles_after_boundary`: Removed forced `body_paragraph → backmatter_body` conversion inside backmatter region (body paragraphs attach naturally via geometric ownership).
- Synthetic ref section (Phase 2.5): Creates synthetic `ref_section` when ref_items exist but no ref_heading, preventing ref scattering as orphans.

---

## [1.5.8] - 2026-05-19

- SQLite + FTS5 database (`paperforge.db`) for fast paper metadata lookup
- `paperforge memory build` / `memory status` / `search`
- `paperforge agent-context` — structured bootstrap for AI agents
- `paperforge dashboard` — backed by SQLite (with file scan fallback)
- Automatic rebuild after sync (fast-path when index hash unchanged)
- Runtime health computation with degraded-status reporting
- JS-native memory state reader (file-based, no Python exec polling)

### Vector Embedding (New)

- Legacy ChromaDB-backed vector storage for OCR fulltext (replaced by `sqlite-vec` in 2.0)
- `paperforge embed build` / `embed status`
- `paperforge retrieve` — semantic search across OCR chunks
- API-only embedding (OpenAI-compatible), no local models
- Configurable API key/base/model via env, plugin settings, or `.env`
- `--resume` / `--force` build modes with persistent build state
- Auto-trigger after OCR via background subprocess

### Embedding Package Refactoring

- Extracted vector logic from `memory/vector_db.py` into dedicated `embedding/` package
- Old modules converted to deprecated forwarding shims
- Removed sentence-transformers dependency (API-only)
- Model change auto-detection: resume mode detects model switch and triggers full rebuild

### Orphan Paper Cleanup (New)

- `paperforge prune` — detect and delete orphan workspaces (dry-run by default)
- `sync --prune` / `sync --prune-force` — integrate into sync pipeline
- Automatic orphan detection after every sync with Obsidian modal popup
- Click-to-toggle selection with paper metadata (title, authors, year, PDF, collection)

### Sync Performance

- Export hash check skips rebuild when BBT files unchanged (~24s → 0.1s)
- `canonical_index_hash` in memory DB meta for fast rebuild skip
- Removed redundant `refresh_paper` calls from build loop

### Plugin UI

- Tabbed settings: Installation + Features
- Runtime Health panel with manual sync button
- Memory Layer and Vector Embedding state machine UI
- Discussion card renders from `discussion.md` with `MarkdownRenderer`
- i18n: full Chinese/English translation for Features tab + orphan modal
- Vector DB config labeled as Experimental

### Discussion System

- Changed from JSON to plain Markdown (`discussion.md`)
- Plugin renders last 3 Q&A pairs with collapsible long answers

### Bug Fixes

- `get_collection()` no longer silently deletes collection on error
- nopdf OCR status resets to `pending` when PDF re-appears
- Embed chunk_count now reports actual DB count, not incremental count
- Plugin: embed build survives settings tab close
- Plugin: fix runtime health sync path for first-launch migration

### Infrastructure

- `release.yml` / `publish.yml` — fixed tag pattern to match `[0-9]*` (no `v` prefix)
- Pre-commit JS syntax hook added

---

## [1.5.7] - 2026-05-19

> Recovery release after 1.5.6 PyPI name conflict. All features listed under 1.5.8.

- Model change auto-detection in embed resume mode
- Orphan modal i18n completed (Chinese/English)
- CHANGELOG.md added

For upgrade: `pip install --upgrade paperforge`
