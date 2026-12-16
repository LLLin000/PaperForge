# PaperForge v2.0.37 — Owner Acceptance Closure Audit

Date: 2026-12-15

Status: **RC candidate fixes applied; PR remains unmerged; no release/tag was created.**

Branch: `chore/rc-2.0.37` (PR #493). Base before closure: `6fb71683`.

## 1. Scope and rule

Owner acceptance of the 12-item manual checklist found 4 passes and 8 failures, plus
cross-lingual Deep Search, cloud OCR status, and OCR speed issues. This pass fixes the
real user-visible failures without expanding the Product Behavior Contract or the
governance framework. Previously COVERED contracts that received real counterexamples
were reopened to `PARTIAL` in the ledger.

## 2. Root causes and fixes

### A. Citation `[@` completion

**Root cause (reproduced in real Obsidian 1.15):**
- On first use, `getSuggestions` awaited the cold base snapshot and returned no rows;
  the popup stayed closed until a later keystroke.
- The Tab scope handler returned `false` whenever a context existed, even when
  `suggestions.useSelectedItem(evt)` declined the key, swallowing Tab.

**Fix:**
- Warm the snapshot at suggest registration; race the first refresh with a bounded
  wait and show a localized Loading sentinel instead of a silent no-op.
- Mirror Obsidian's official Tab handling: consume Tab only when `useSelectedItem`
  returns true; composing and no-suggestion cases fall through.
- Keep ArrowUp/Down, Enter, Esc, close-before-insert ordering, auto-pair `]`
  consumption, cursor placement, and editor refocus.

**Evidence:**
- `paperforge/plugin/tests/citation-suggest.test.ts` — first-use loading sentinel,
  late refresh, Tab accept/decline/composing, insert/no-op sentinel.
- Real Obsidian 1.15 isolated-vault probe: first `[@` produced a visible 15-item
  popup; ArrowDown changed selection; Tab and Enter both inserted a citation and
  closed the popup.

### B. Deep links and PDF landing

**Root causes:**
- Obsidian's URI parser overwrites query `action` with the registered handler name
  (`paperforge`); only `target` survives. The handler already preferred `target`,
  but key aliases and companion bootstrap ordering were incomplete.
- `openPaperPdf` re-scrolled an existing PDF leaf to the explicit `page` after
  `setViewState`, overriding the annotation's actual page.
- `PaperForgeStatusView.open` called `_detectAndSwitch` before a fresh leaf's
  `onOpen` bootstrap finished; bootstrap then overwrote the deep-link paper/search
  target with the active-file resolution.

**Fix:**
- Resolve protocol keys via snapshot (`zotero_key` / `citation_key`) and backend
  `paper-lookup <query>` (DOI/text fallback).
- Prefer annotation page over explicit page; clamp invalid page with a localized
  Notice; unknown annotation does not crash.
- Skip the post-reveal scroll when `annId` is present.
- Add `PaperForgeStatusView._openReady` and await it before applying deep-link
  paper/search focus; keep the mock-compatible readiness fallback.
- Add `pdf_path` to the base snapshot and normalize wikilinks/backslashes.

**Evidence:**
- `paperforge/plugin/tests/pdf-annotator-upgrade.test.ts` — `page=2` + annotation
  on page 5 lands page 5; unknown annotation falls back with Notice.
- `paperforge/plugin/tests/dashboard-sidebar.test.ts` — waits for late-built view.
- `paperforge/plugin/tests/commands.test.ts` — async key resolver, protocol routing.
- Real Obsidian 1.15 isolated-vault probe: citation-key `open-companion` focused the
  panel with the paper title, `search` focused the query, and `open-pdf page=2`
  landed the PDF view on page 2.

### C. File explorer multi-select batch OCR

**Root cause:** `files-menu` accepted only `.md`; PDF-only and mixed selections were
ignored, and base snapshot exposed no `pdf_path` for synchronous resolution.

**Fix:**
- Both `files-menu` and single-file `file-menu` accept `.md` and `.pdf`.
- Normalize wikilinks, aliases, backslashes, `./`, leading `/`, and URI escapes.
- Match `main_note_path`, `pdf_path`, and `<zotero_key>.pdf` fallback.
- Deduplicate mixed selections by canonical key, display correct count, include only
  `has_pdf` rows.
- Expose `pdf_path` in the base snapshot DTO and Rust daemon snapshot JSON.

**Evidence:**
- `paperforge/plugin/tests/commands.test.ts` — mixed md+pdf dedupe, wikilink
  `pdf_path`, `has_pdf=false` exclusion, single-PDF menu.
- `paperforge/plugin/tests/client/main-ocr-run-cutover.test.ts` — request scope.
- Residual: native file-explorer DOM multi-select + right-click menu click still
  needs owner real-environment retest.

### D. Cross-lingual Deep Search

**Measured root cause (read-only real 972-paper vault):**
- Active model `minishlab/potion-multilingual-128M` (256-d) has weak zh↔en
  alignment: translation similarity ~0.45–0.50; a relevant English chunk scored
  ~0.30–0.48 while Chinese chunks scored ~0.60–0.67.
- Vector search and sqlite-vec were working; `commands/retrieve.py` nonetheless
  hardcoded `route_explanation.hybrid: true`.
- Installed GTE (`gte-multilingual-base-int8`, 768-d) alignment was ~0.73–0.84,
  relevant English ~0.72, but query-time GTE chunk encoding is ~0.12 s/chunk.

**Fix:**
- Add `paperforge/embedding/crosslingual_bridge.py`: deterministic GTE title-vector
  cache (SHA-256 over sorted paper titles + model + dim), atomic writes, single-flight
  `.building` lock, detached builder subprocess so short-lived CLI exits do not kill
  the build, and a bounded in-process thread fallback for warm workers.
- For CJK queries on potion only: rank paper titles with the cached GTE vectors, then
  run bounded scoped potion chunk recall (top 8 papers × 2 hits) and merge a
  `crosslingual_bridge` channel into the existing RRF pool.
- Keep the bridge lazy on cold cache (`bridge_building`), no forced paid LLM, no
  hardcoded medical dictionary.
- Make `route_explanation` truthful: report `bm25`, `body_vec`, `object_vec`,
  `crosslingual_bridge`, `bridge_attempted`, counts, and `degraded_reason`.
- Add `_route_diagnostics` to hits and pass bridge scores/ranks through to matches.

**Evidence:**
- `tests/test_crosslingual_bridge.py` — 12 tests: ranking, cache invalidation,
  corrupt/wrong-model cache, encoder failure, deferred build, detached process
  survival, lazy cold-path encoder factory, warm latency, hybrid integration,
  degraded diagnostics.
- Real 972-paper vault smoke: warm bridge returned English evidence at rank 3 for a
  Chinese query; cold query returned `bridge_building` while the detached builder
  filled the cache.
- Residual: 30-query Chinese/English Recall@K/MRR/nDCG corpus evaluation is not yet
  fixed as a repeatable benchmark; warm short-lived CLI pays GTE model load (~8 s per process; warm plugin worker
  avoids repeat loads); GTE memory overhead is ~190–340 MB.

### E. Cloud OCR performance and status

**Root causes:**
- Fixed 15 s poll interval; freed slots waited for the next cycle.
- Timeout budget was cycle-count based; naive faster polling would shorten it.
- Progress only reported settled papers; Task Center showed one generic OCR row.

**Fix:**
- Add `PAPERFORGE_POLL_FAST_INTERVAL` (default 2 s) with exponential backoff to
  `PAPERFORGE_POLL_INTERVAL` (default 15 s).
- Preserve wall-clock budget `max_poll_cycles × max_interval` (default 900 s); keep
  interval=0 fixed-cycle test semantics.
- Refill freed slots before sleeping without consuming a cycle or advancing backoff.
- Emit observable per-paper phases: `uploading`, `remote_queued`, `remote_running`,
  `downloading`, `postprocessing`, `indexing`, `done`, `failed`; no fake page percent
  or ETA.
- Pass `phase` NDJSON events with `item_id` through action hooks.
- Task Center UI: batch counts (completed/active/pending/failed) and active paper
  phase rows with elapsed time.

**Evidence:**
- `tests/test_ocr_poll_phases.py` — 6 tests: budget/backoff helpers, fast completion,
  no-budget-shortening, same-cycle refill without duplicate POST, stop detach,
  NDJSON phase shape; combined focused OCR suites: 64 passed.
- `paperforge/plugin/tests/activity-popover.test.ts` — batch summary and phase rows,
  no fake percentages.
- `paperforge/plugin/tests/client/main-ocr-run-cutover.test.ts` — event-to-batch
  projection and cleanup.
- Real Obsidian 1.15 screenshot probe (Light/Dark) rendered the OCR batch summary and
  three active phase rows with real plugin styles.
- Residual: real provider latency/throughput/429 benchmark was not run (avoided
  consuming paid cloud quota); no claim of measured speedup beyond polling/refill
  mechanics.

## 3. Verification run after final edits

- Python focused: `pytest tests/test_crosslingual_bridge.py tests/test_ocr_poll_phases.py
  tests/test_product_behavior_contract.py tests/test_technical_docs_sync.py -q` →
  **56 passed** (plus OCR/retrieval suites: 93 passed; contract/docs: 56 passed).
- Plugin full suite: `npx vitest run` → **81 files passed, 1 skipped; 1122 tests passed,
  1 skipped**.
- Plugin build: `npm run build` → typecheck + production bundle OK
  (`main.js` ~1.2 MB).
- Rust: `cargo test --offline --quiet --manifest-path crates/paperforge-daemon/Cargo.toml
  base_snapshot` → **6 passed**.
- Contract lint: `python scripts/contracts_lint.py` → **OK, 226 contracts, 15 domains,
  COVERED=119, PARTIAL=96, MISSING=10, DEFECT=0, RULE=1**.
- Real Obsidian 1.15 isolated-vault probes: citation first-use/arrow/Tab/Enter, companion
  citation-key focus, search query focus, open-pdf page 2.
- Real 972-paper vault: cross-lingual bridge smoke (English evidence rank 3) and
  `bridge_building` cold diagnostics.

## 4. Contract ledger changes

Reopened after real counterexamples:
- `CITE-008`: COVERED → PARTIAL (first-use fix + real-host probe; owner retest pending).
- `PDF-011`: COVERED → PARTIAL (annotation page preference + real host page retest pending).
- `LIB-014`: COVERED → PARTIAL (companion bootstrap readiness; owner retest pending).

Upgraded:
- `MEM-015` / `READ-010`: MISSING → PARTIAL (bridge + tests + real-vault smoke; 30-query
  evaluation corpus still pending).

Evidence strengthened without status change:
- `LIB-012`, `OCR-003` (plus docs paths).

## 5. Commit map

- `12ecf0a7` — OCR activity batch UI shell.
- `5f1680c4` — citation first-use, PDF deep-link landing, protocol key resolution,
  PDF batch OCR menus.
- `a2cc44c2` — OCR adaptive polling, same-cycle refill, phase telemetry.
- `9a56bac7` — cross-lingual GTE title bridge, detached builder, lazy encoder,
  truthful route diagnostics.
- `ed964710` — wire OCR batch event state and companion bootstrap readiness.
- `96225698` — reopen contracts and update ratchet baseline.

## 6. Still unverified / release blockers

1. Owner real Windows Obsidian retest for CITE-008, CITE-009/UI-014 (physical Chinese
   IME), PDF-011, and LIB-014.
2. Real OS `obsidian://` cold/hot second-instance forwarding (internal handler path
   verified; OS shell handoff remains manual).
3. Real file-explorer DOM multi-select right-click menu click (event + real TFiles and
   PDF mapping covered; native menu click remains manual).
4. Cloud OCR real-provider benchmark/429/quota behavior (stub-only verification by
   design; no paid calls made).
5. 30-query cross-lingual retrieval evaluation (Recall@K/MRR/nDCG) and optional GTE
   warm-worker preloading.


## 7. Final hardening addendum (2026-12-15)

Scope stayed inside the existing RC: no new governance framework, no release/tag.

### Cross-lingual bridge
- Cache path is now isolated by vault identity + model id + cache version, under
  `PAPERFORGE_HOME` / `PAPERFORGE_CACHE_DIR` (or OS user cache fallback). Existing
  per-vault caches are not shared or thrashed across vaults.
- Detached-builder launch uses a `filelock`-guarded claim/create critical section and
  returns `started` / `already_running` / `failed`; the thread fallback only runs on
  a real spawn failure and never duplicates an already-running cross-process build.
  Stale markers (>300 s) are reclaimed; child/thread clear only their own token.
- Domain scope is enforced for title candidates and per-paper bridge chunk recall.
  Missing GTE artifacts report `gte_artifacts_missing` instead of spawning/trying
  silently; corrupt/wrong-model cache rebuilds; `bridge_build_failed` is explicit.
- 30-query multi-domain Chinese/English evaluation harness added at
  `scripts/dev/retrieval_crosslingual_eval.py`.
  - Synthetic 30-title corpus, 19 domains, real local GTE: Recall@1/5 = 1.0/1.0,
    MRR = 1.0, nDCG@5 = 1.0; lexical Chinese-query baseline Recall@5 = 0.40.
  - Same corpus with potion-multilingual-128M: Recall@1/5 = 0.733/0.967, MRR = 0.825,
    nDCG@5 = 0.861.
  - Cold title encode 2.17 s; warm query p50 1.39 s / p95 1.49 s; process RSS ~340 MB
    (GTE int8 model loaded). Results are on an easy synthetic title corpus, not a claim
    of full real-vault body retrieval quality; bridge remains disableable via
    `PAPERFORGE_NO_CROSSLINGUAL_BRIDGE=1`.

### Cloud OCR scheduling
- New upload resets exponential backoff and extends the wall-clock poll budget from
  that upload, so a large batch or last-batch upload near the old deadline is not cut
  off; per-paper timeout and resume-from-saved-job semantics remain intact.
- 429 `Retry-After` is parsed and honored as a minimum sleep (bounded by max(interval,
  300 s)); polling sleep is clamped to remaining budget.
- Prequeued/reconnected jobs emit `remote_queued`/`remote_running`; provider retry
  emits `retrying` (UI label “等待重试” / “Retrying”); final provider failure emits
  `failed`; per-key index failure emits `failed` and does not abort remaining keys.
- No paid cloud OCR call was made; provider latency/throughput benchmark remains
  owner-authorized work.

### PDF selection safety
- Canonical `main_note_path` / `pdf_path` exact matches take priority; multiple exact
  matches fail closed.
- `<zotero_key>.pdf` fallback is allowed only under configured/known controlled
  roots (literature/resources/system) and only when exactly one row matches; unrelated
  same-named PDFs and ambiguous matches are ignored.

### Verification (this hardening pass)
- Python focused: `tests/test_crosslingual_bridge.py` (18) + `tests/test_ocr_poll_phases.py`
  (11) → 29 passed; `tests/test_ocr_batch_stress.py` → 4 passed; retrieve suites → 22
  passed; combined contract/docs/shard/OCR/bridge run → 75 passed; `ruff check` on new
  bridge/eval/test files → clean.
- Plugin: full Vitest suite → **1123 passed / 1 skipped (1124)**; production build →
  typecheck + bundle OK (`main.js` 1.2 MB).
- Contract lint: **OK**, 226 contracts / 15 domains / COVERED=119 / PARTIAL=96 /
  MISSING=10 / DEFECT=0 / RULE=1.
- `python scripts/preflight.py` → 9/9 passed.
