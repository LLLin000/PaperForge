# PaperForge — Agent Operating Guide

> **Home Control Plane**: Linked to `LLLin000/home` (`standards_version: 1.0.3`, `family_id: paperforge`, manifest `.home-link.yaml`).
> Follow `home/standards/{DESIGN-SYSTEM-CORE,WORKFLOW-CORE,SCHOLARLY-FIDELITY-CORE,TAG-TAXONOMY,RELEASE-POLICY,RFC-SCHEMA-v1}.md` and update each RFC's ` ```yaml rfc-status ` block in real time.

> Principles and execution rules for this project. Detailed how-tos live in `docs/` and project skills.
>
> **Architecture (ADR-024)**: Zero-Python Rust Core (`crates/paperforge-daemon/`, `crates/paperforge-reconstruct/`) + Obsidian Plugin (`paperforge/plugin/`) + pinned Rust companion binaries (`paperforge-ocr-rs v0.2.2`, `paperforge-embed v0.2.0`, `paperforge-trans v0.4.4`, `paperforge-fetch v0.1.7`) + zero-dependency skills (`paperforge/skills/`).

Stable native daemon entry points: `search` (SQLite FTS5 + metadata/memory search), `status` (pipeline health), `sync` (Zotero sync + EasyScholar `.cc` metrics + Day-1 `:meta_abstract` ONNX embed), `ocr` (`OCR -> build_memory_db -> maybe_trigger_auto_embed`, plus `ocr --dry-run` for Base `建立索引` plans), `related` (Title+Abstract TF-IDF + ONNX vector scoring). Full reference: `docs/COMMANDS.md` & `docs/HANDOFF.md`.

---

## Design Rules

### 1. Zero-Python Rust Core & Companion Boundary (ADR-024)

- **Single Native Engine (`crates/paperforge-daemon/`)**: All runtime control, Zotero sync, EasyScholar `.cc` 4-layer anti-ban metrics, SQLite `paperforge.db` management, Day-1 `:meta_abstract` local ONNX embedding, TF-IDF `related`, MCP, and `ocr` orchestration run natively in Rust. Do **not** re-introduce Python runtime dependencies, `uv`/virtualenv installers, `local_query_worker`, or `index` / `index.run` (retired in favor of native `ocr` + `ocr --dry-run`).
- **Standalone Rust OCR Engine (`LLLin000/PaperForge-ocr`, `paperforge-ocr-rs v0.2.2`)**: Passed the R0–R4 shadow parity gate (`1.7x–2.75x` faster, `20/20` byte-deterministic) and replaces the legacy 42.7K-line Python V3 OCR in this repo.
- **Version SSOT**: `paperforge/plugin/manifest.json` is the canonical version source of truth, synced across root `manifest.json`, `versions.json`, `paperforge/plugin/versions.json`, `crates/paperforge-daemon/Cargo.toml`, `paperforge/plugin/package.json`, and root `package.json` (`python3 -I scripts/check_version_sync.py`).
- **Zero-Dependency Skill Helpers**: Scripts in `paperforge/skills/paperforge/scripts/` (`pf_deep.py`, `pf_bootstrap.py`) must use Python stdlib only and run cleanly under `python3 -I` with zero `import paperforge`.

### 2. OCR Stage Ordering & Figure `inner_text` Contract

The OCR pipeline (executed by companion `paperforge-ocr-rs v0.2.2`) has a fixed stage ordering because each stage depends on fields stamped by earlier stages:

raw blocks → seed roles → pre_match_normalize → figure/table matching → post_match_normalize → apply_object_writebacks → write inventory → extract objects → render

Key invariants:

- **writeback before write_inventory** — `apply_object_writebacks` stamps `associated_text_block_ids` onto the in-memory figure inventory before checkpointing to disk.
- **matching on candidate roles, not final roles** — matching reads `role_candidate → role → seed_role` so figure/table matching sees caption candidates before normalize hard-commits roles.
- **Figure `inner_text` is figure content, not body text** — blocks identified as `figure_inner_text` (axis labels, panel markers, nomogram variable names) are absorbed via bbox expansion into the cropped figure image; never emit a separate text dump of `inner_text` below a figure image.

### 3. Unified Organizer SSOT, Clean Notes & Honest Probing (`D-1`～`D-8`)

- **Unified `paperforge.db` Organizer SSOT (`D-1`)**: `org_folders` and `org_memberships` live in `paperforge.db` (mirrored atomically to `.paperforge/config/org-snapshot.json`), survive `memory build` shadow-DB swaps, and **never** invalidate `vec_*` / `body_units` / `object_units` / `build_state` (0 vector rebuilds on folder moves).
- **Selective Frontmatter Projection & Human-Sovereign Notes (`D-2`, `D-3`)**: Rust `org_ops.rs` is the sole atomic writer projecting `projects: [...]` onto **only affected `.md` notes**; Zotero `collection_tags` stays read-only. Never auto-project Research Memory blocks into user `.md` notes unless explicitly requested.
- **Canonical Note & Sync Contract (`D-6`)**: Note path is `<lit_dir>/<domain>/<KEY> - <slug>/<KEY>.md`; external OS `pdf_path` never uses `[[...]]`; YAML omits duplicate `abstract:` (kept in note body + SQLite); `sync` immediately populates `papers` + `paper_fts` and fail-soft runs local ONNX `:meta_abstract` embedding (`potion-multilingual-128M`) when installed.
- **EasyScholar `.cc` 4-Layer Anti-Ban (`D-7`)**: Always target `www.easyscholar.cc` (never `.cn`) with 90-day hit / 7-day miss SQLite cache + normalized-name/ISSN dedup, `0.35s` pacing, `25`-journal per-sync cap with backfill, and `429`/`403`/3-error `15m` circuit breaker.
- **Hybrid Native UI, AsterLab C1 Calm Aesthetic & Zero Fake-Green (`D-4`, `D-5`, `D-8`)**: Preserve the 224px Organizer Tree, `[表格 | 卡片]` toggle, Bottom Floating Selection Dock (`[建立索引]` -> native `ocr`), Screening SidePeek, 90/10 Monochrome Graphite + Instrument Amber palette, `>= 12px` CJK floor, `LayerStack` LIFO Escape, and strict zero fake-green status reporting across probes and settings.

### 4. Balance storage, memory, and runtime performance

During every design and implementation decision, explicitly weigh **disk storage footprint**, **memory usage**, and **runtime performance (speed)** against the concrete feature requirement, and choose the optimal trade-off rather than optimizing one axis blindly.

- **Storage**: Do not persist redundant or cheaply regenerable artifacts (e.g., keep PDF page renders in memory instead of duplicating disk caches, unify artifact formats, and pair every cache/backup/DB table with a clear lifecycle and reclamation path).
- **Memory**: Keep working sets, batch windows, and worker pools bounded — never load full-vault corpora or unbounded image/vector buffers into RAM when streaming or chunking suffices.
- **Performance**: Keep interactive paths (UI reads, preflight/describe, Base snapshots) free of full-library scans; prefer incremental/scoped updates over full rebuilds; and validate speed trade-offs with real wall-clock timings (`npm run bench`, real Chromium chaos harnesses) rather than guessing.

### 5. No Machine Paths & Patch-Only Releases (`D-9`, `D-10`)

- Never commit machine-identifying paths or secrets into tracked files (`python3 -I scripts/check_machine_paths.py`, `python3 -I scripts/check_no_evidence_tracking.py`). Always use generic placeholders (`<vault>`, `<workspace>/PaperForge`, `~/.paperforge/`).
- Follow patch-only default bumps (`X.Y.Z -> X.Y.(Z+1)`) across `PaperForge` and companion repos unless explicitly instructed otherwise.

### 6. Enterprise Closed-Loop Development & Living RFC Gate (`docs/rfcs/`)

- **Tiered RFC-First Gate (`docs/DEVELOPMENT-WORKFLOW.md`)**: Every non-trivial change must be triaged (`T0`–`T3`) before writing production code. `T2`/`T3` requirements MUST freeze their Outer Loop in `docs/rfcs/` (`XC-YYYY-NNN-*`, `FE/BE/FS-YYYY-NNNX-*`) using the matching template under `docs/rfcs/templates/`; `T1` defects use `hotfix-card.md` (`HF-YYYY-NNN-*`) or append a PDCA Revision to the feature's RFC.
- **3 Mandatory Splitting Red Lines**: Never bloat a single RFC or duplicate definitions across RFCs. (1) Any mechanism shared across ≥2 domains/surfaces MUST split into `docs/rfcs/XC-YYYY-NNN-<slug>.md`; (2) any control-authority conflict over state/gestures/data MUST split into an independent `XC-YYYY-NNN` arbitration contract; (3) any complex sub-component with its own lifecycle MUST promote to its own suffixed file (e.g. `FE-2026-003A/B/C`). All `related_rfcs` MUST be strictly bidirectional (enforced by `scripts/check_closed_loop_hygiene.py`).
- **Live Middle/Inner Loop Synchronization**: Update Middle Loop source anchors and Inner Loop evidence in the RFC during implementation. Any bug or v2 iteration MUST start from its archived RFC/`XC-` contract and complete the 4-step PDCA loop.

---

## Execution Rules

### 1. Zero-Python Verification Gates (Required Before Commit / Push)

1. **L0 Static Gates**:
   - `python3 -I scripts/check_version_sync.py`
   - `python3 -I scripts/check_machine_paths.py`
   - `python3 -I scripts/check_no_evidence_tracking.py`
   - `python3 -I scripts/contracts_lint.py`
   - `python3 -I scripts/check_closed_loop_hygiene.py`
   - `python3 -I scripts/check_module_graph.py --check`
   - `python3 -I paperforge/skills/paperforge/scripts/pf_deep.py --help`
2. **Rust Core (`crates/paperforge-daemon` & `crates/paperforge-reconstruct`)**:
   - `cargo fmt --check`, `cargo clippy`, and `cargo test` (`-- --test-threads=1` for daemon).
3. **Obsidian Plugin (`paperforge/plugin/`)**:
   - `npm run build && npm run typecheck && npm run gallery && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench`
   - From repo root: `npm run lint:css && npm run lint:obsidian-review`
4. **Chromium UI Chaos** (when touching UI/reader/CSS/Base/Settings):
   - `python3 scripts/dev/run_all_ui_chaos.py`

If any required gate fails, do not push. No exception.

### 2. Commit granularity

One logical change per commit. A logical change is: a bug fix, a feature, a refactor. Not "fix + new test + unrelated lint." Every commit message must state what changed and why — the rationale that a reviewer (human or agent) needs to decide whether it's correct.

### 3. Post-session

Record user-visible behavior changes in the release notes and keep the public documentation aligned with the shipped command surface.

### 4. UI visual verification & outcome summaries

- **UI changes require screenshots**: Whenever a task adds or modifies Obsidian plugin UI, layout, or styling, render real `@2x` screenshots (Light + Dark themes and key interactive states using the actual `styles.css` and view components), inspect them visually before finishing, fix any layout/contrast/clipping defects, and include the screenshots in the final response.
- **Outcome-first summaries**: Every final summary must explicitly state both **what was changed** (components/capabilities) and **what concrete user-visible effect / UX behavior it achieves** — never stop at a bare file list or test counts.

---

## Agent skills

The packaged `paperforge/skills/` directory is the source of the PaperForge skill content. Deploy it into the user's vault via the plugin Skill Hub (`skillSyncHub` / `skillSyncAll`) or the `paperforge-skills-<tag>.tar.gz` release bundle; repository-local agent workspaces are not part of the product source.

---

## Reference

| Topic                            | Location                                  |
| -------------------------------- | ----------------------------------------- |
| Closed-loop dev workflow (SSOT)  | `docs/DEVELOPMENT-WORKFLOW.md`            |
| Living RFCs & XC contracts hub   | `docs/rfcs/README.md`                     |
| Dev handoff & decision log       | `docs/HANDOFF.md`                         |
| Documentation index              | `docs/README.md`                          |
| Architecture                     | `docs/ARCHITECTURE.md`                    |
| Getting started                  | `docs/getting-started.md`                 |
| Command & MCP reference          | `docs/COMMANDS.md`                        |
| User manual                      | `docs/user-manual.md`                     |
| UI & UX Design System (SSOT)     | `docs/DESIGN-SYSTEM.md`                   |
| Component UX Audit Matrix        | `docs/DESIGN-AUDIT-MATRIX.md`             |
| Install & Update Architecture    | `docs/INSTALL-AND-UPDATE-ARCHITECTURE.md` |
| Historical archive (Python v2.0) | `docs/archive/README.md`                  |
