# PaperForge — Agent Operating Guide

> Principles and execution rules for this project. Detailed how-tos live in `docs/` and project skills.

Stable command entry points: `paperforge search` (metadata/fulltext search), `paperforge status` (pipeline health), `paperforge sync` (Zotero/library sync). Full reference: `docs/COMMANDS.md`.

---

## Design Rules

### 1. The pipeline is a contract, not code

The OCR pipeline has a fixed ordering because each stage makes assumptions about what the previous stage has written. Breaking the order breaks those assumptions silently — no crash, just wrong output.

The order is:

raw blocks → build structured (seed roles) → pre_match_normalize → figure/table matching → post_match_normalize → apply_object_writebacks → write inventory → extract objects → render

Key invariants:

- **writeback before write_inventory** — `apply_object_writebacks` stamps `associated_text_block_ids` onto the in-memory figure inventory. If inventory is written before writeback runs, those claims are lost from disk. The in-memory `figure_inventory` dict is the one source of truth during a session; the JSON file is a checkpoint.
- **matching on candidate roles, not final roles** — V3 runs matching with `role_candidate` set but `role` still at `seed_role`. The matching code uses `_match_role()` which reads `role_candidate → role → seed_role` in priority order. This is intentional: it lets figure/table matching see caption candidates before normalize hard-commits their role.

### 2. V3 is on by default; trust the shadow

`OCR_PIPELINE_V3=0` reverts to legacy. V3 was enabled after a 555-paper full vault corpus diff: 547/555 no diff, 5/555 v3 improvements (3 more figures found, 2 block boundary corrections). All 5 diffs were v3 being more correct.

Trading rule: if V3 produces a different answer than legacy, believe V3. Legacy's normalize-then-match order prematurely hardens roles before matching can see caption candidates. V3 defers role commit until after matching. The diff evidence supports this.

### 3. Figure inner_text is figure content, not body text

Blocks identified as `figure_inner_text` (y-axis labels, panel markers, nomogram variable names) belong in the cropped figure image, not as separate text in the render. The chain:

`tag_figure_contained_text` or side-adjacent scoring → stamps `_object_owner_id` on the block → `extract_and_write_objects` expands crop bbox to include the block → `render_figure_object_markdown` outputs only image + Legend

Never add a text listing of inner_text below a figure image. The bbox expansion IS the merge. This applies equally to side-adjacent and contained-text blocks — role unifies them.

### 4. Ownership evidence is the test surface

The `apply_object_writebacks` seam is where figure/table ownership claims are stamped onto blocks. Test through this interface: if the claim is wrong, the problem is in the scoring or the inventory, not in the writeback. Tests should assert on `block["_object_owner_id"]` and `block["_object_association_reason"]` after writeback runs.

### 5. Balance storage, memory, and runtime performance

During every design and implementation decision, explicitly weigh **disk storage footprint**, **memory usage**, and **runtime performance (speed)** against the concrete feature requirement, and choose the optimal trade-off rather than optimizing one axis blindly.

- **Storage**: Do not persist redundant or cheaply regenerable artifacts (e.g., keep PDF page renders in memory instead of duplicating disk caches, unify artifact formats, and pair every cache/backup/DB table with a clear lifecycle and reclamation path).
- **Memory**: Keep working sets, batch windows, and worker pools bounded — never load full-vault corpora or unbounded image/vector buffers into RAM when streaming or chunking suffices.
- **Performance**: Keep interactive paths (UI reads, preflight/describe, Base snapshots) free of full-library scans; prefer incremental/scoped updates over full rebuilds; and validate speed trade-offs with real wall-clock timings on a realistic corpus rather than guessing.

### 6. Unified Organizer SSOT, Clean Notes & Release Discipline

- **Unified `paperforge.db` Organizer SSOT**: `org_folders` and `org_memberships` live in `paperforge.db` (mirrored to `.paperforge/config/org-snapshot.json`) and never invalidate `vec_*` / `body_units` / `build_state`. Only affected `.md` notes receive read-only `projects: [...]` frontmatter projection; never auto-project Research Memory into user `.md` notes unless explicitly requested.
- **No Machine Paths & Patch-Only Releases**: Never commit machine-identifying paths or secrets into tracked files (`python scripts/check_machine_paths.py`). Follow patch-only default bumps (`X.Y.Z -> X.Y.(Z+1)`) unless explicitly instructed otherwise.

---

## Execution Rules

### 1. Two verification phases

Before committing: (a) run the focused suite (`105 tests — v3 + writeback + tail settlement + appendix numbering + rendering`), (b) if changing figure/table matching, also run the full figure test suite.

If focused suite fails, don't push. No exception.

### 2. Rebuild before debug

If a production paper has wrong output, rebuild it with `python scripts/dev/ocr_rebuild_paper.py <KEY>` before investigating. The rebuild runs the current code path; what's on disk may be stale.

### 3. Start from context, not grep

The project has many interlocking modules. Use `search_graph` (codebase memory MCP) to trace call chains before opening files. `trace_path("build_figure_inventory", direction="both")` gives callees and callers in one shot. `get_code_snippet("_score_side_adjacent_text_claim")` gives the exact function body without the 6295-line file dump.

### 4. Commit granularity

One logical change per commit. A logical change is: a bug fix, a feature, a refactor. Not "fix + new test + unrelated lint." Every commit message must state what changed and why — the rationale that a reviewer (human or agent) needs to decide whether it's correct.

### 5. Post-session

Record user-visible behavior changes in the release notes and keep the public documentation aligned with the shipped command surface.

### 6. UI visual verification & outcome summaries

- **UI changes require screenshots**: Whenever a task adds or modifies Obsidian plugin UI, layout, or styling, render real `@2x` screenshots (Light + Dark themes and key interactive states using the actual `styles.css` and view components), inspect them visually before finishing, fix any layout/contrast/clipping defects, and include the screenshots in the final response.
- **Outcome-first summaries**: Every final summary must explicitly state both **what was changed** (components/capabilities) and **what concrete user-visible effect / UX behavior it achieves** — never stop at a bare file list or test counts.

---

## Agent skills

The packaged `paperforge/skills/` directory is the source of the PaperForge skill content. Deploy it into the user's vault with the documented `paperforge skill` command; repository-local agent workspaces are not part of the product source.

---

## Reference

| Topic                            | Location                                  |
| -------------------------------- | ----------------------------------------- |
| Cloud dev handoff & decision log | `docs/HANDOFF.md`                         |
| Technical reference (compiled)   | `docs/PAPERFORGE-TECHNICAL-REFERENCE.md`  |
| Subsystem handbook (14 chapters) | `docs/handbook/`                          |
| Documentation index              | `docs/README.md`                          |
| Architecture                     | `docs/ARCHITECTURE.md`                    |
| Getting started                  | `docs/getting-started.md`                 |
| Command docs                     | `docs/COMMANDS.md`                        |
| User manual                      | `docs/user-manual.md`                     |
| UI & Base Design                 | `docs/OBSIDIAN-UI-AND-BASE-DESIGN.md`     |
| Install & Update                 | `docs/INSTALL-AND-UPDATE-ARCHITECTURE.md` |
| Migration guide                  | `docs/MIGRATION-v1.2.md`                  |
