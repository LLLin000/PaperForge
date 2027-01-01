# PaperForge PDF Reader & Host Performance Benchmark

> Reproducible quantitative benchmark specification and **Before vs. After** evidence ledger for the PaperForge Obsidian plugin and PDF reader engine.

---

## 1. Benchmark Environment & Methodology

| Parameter | Value |
| --- | --- |
| **Baseline Commit (`master`)** | `2fcf81fb61330b94512d085819d4a0582d8b2eb2` (`v2.0.11`) |
| **Host OS / Runtime** | Windows (`win32`), Node `v24.11.1`, Vitest `v2.1.9` (`jsdom`) |
| **Real Browser Engine** | Chromium `158.0.8127.38` (`<chrome_path>`) via `playwright-core` + CDP |
| **High-DPI Test Profile** | `devicePixelRatio = 2.5`, `scale = 1.65 ~ 2.0` (`1.8` scroll / `2.0` peak), A4 `595 × 842 pt` |
| **Stress Workloads** | 100-page scroll (Vitest), 80-page / 240-annotation scroll + zoom (Chromium), 15× Ctrl+wheel burst in 150 ms, 15× `paperforge:state-changed` burst, 900-item/page dense 2-column selection fixture |

### Suites

1. **Deterministic Runtime Suite** — [`paperforge/plugin/tests/perf-pdf-runtime.test.ts`](../paperforge/plugin/tests/perf-pdf-runtime.test.ts)
   Measures canvas RGBA pixel footprint, eviction & `visibilitychange` release, Ctrl+wheel zoom `RenderTask` concurrency & `.pf-pdf-page` layout writes, `state-changed` -> `listAnnotations()` coalescing, and dense 2-column DOM span count / reading-order selection contamination.
2. **Real Headless Chromium Stress Suite** — [`scripts/dev/bench_pdf_chromium.mjs`](../scripts/dev/bench_pdf_chromium.mjs)
   Bundles the live `paperforge/plugin/src/views/pdf-annotator.ts` + `styles.css` with `esbuild` and measures real Blink/V8 metrics over CDP (`JSHeapUsedSize`, `Nodes`, `LayoutCount`, `LayoutDuration`), `PerformanceObserver("longtask")`, `requestAnimationFrame` P50/P95/Max frame times, and mounted `<canvas>` pixel bytes.
3. **Host-Impact Scorecard** — [`paperforge/plugin/tests/perf-benchmark.test.ts`](../paperforge/plugin/tests/perf-benchmark.test.ts)
   Measures plugin `onload()`, collapsed sidebar RPC suppression, 2,000-paper Bases & OCR Workspace rendering, Quick Switcher latency, CSS hygiene, and bundle size.

---

## 2. How to Run

### Vitest Deterministic Runtime Benchmark

```bash
cd paperforge/plugin
npx vitest run tests/perf-pdf-runtime.test.ts --reporter=verbose
```

To strictly enforce post-upgrade target budgets (for post-merge CI / verification):

```bash
cd paperforge/plugin
PF_PERF_ENFORCE_BUDGETS=1 npx vitest run tests/perf-pdf-runtime.test.ts --reporter=verbose
```

### Real Chromium Stress Benchmark

Requires `esbuild` (installed in `paperforge/plugin/node_modules`), `playwright-core` (local or global `node_modules`), and a local Chrome, Edge, or Playwright Chromium binary.

```bash
node scripts/dev/bench_pdf_chromium.mjs --pages=80 --dpr=2.5 --scale=1.8
```

Options:

- `--pages=80` — Simulated page count (50–100 recommended; spawns `3 × pages` annotations)
- `--dpr=2.5` — Emulated `deviceScaleFactor`
- `--scale=1.8` — Initial PDF zoom scale
- `--json` — Emit machine-readable JSON metrics
- `--allow-missing` — Exit `0` with a skip notice if `playwright-core` or a browser binary is unavailable
- `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/path/to/chrome` — Override automatic Chrome/Edge detection

---

## 3. Before vs. After Comparison

### 3A. Deterministic Runtime Metrics (`perf-pdf-runtime.test.ts`)

| Metric | Before (`master` `2fcf81fb`) | After (Post-Merge) | Target Budget |
| --- | --- | --- | --- |
| **Canvas peak mounted (100p scroll @ DPR=2.5, scale=1.8)** | `9 canvases` | `5 canvases` | `<= 5 canvases` |
| **Canvas peak pixel memory (100p scroll @ DPR=2.5, scale=1.8)** | `348.37 MB (91.32 Mpx)` | `114.40 MB (29.99 Mpx)` (`-67.2%`) | `<= 120.00 MB (<= 30 Mpx)` |
| **Single-canvas max pixels (DPR=2.5, scale=2.0)** | `12.52 Mpx (47.78 MB)` | `6.00 Mpx (22.88 MB)` (`-52.1%`) | `<= 6.00 Mpx (<= 24.00 MB)` |
| **Effective canvas DPR @ `devicePixelRatio=2.5`** | `2.50x` | `1.92x` | `<= 2.00x` |
| **Visibility-hide (`document.hidden=true`) canvas release** | `8 -> 8 canvases (318.73 MB -> 318.73 MB)` | `4 -> 1 canvases (91.52 MB -> 22.88 MB)` (`-75.0%`) | `<= 1 canvas retained` |
| **Ctrl+wheel burst (15×/150ms): `page.render()` calls during burst** | `15 calls (16 total w/ settle)` | `0 during burst` | `<= 3 during burst` |
| **Ctrl+wheel burst: peak concurrent uncancelled renders** | `9 concurrent (0 cancelled)` | `1 concurrent` | `<= 3 concurrent` |
| **Ctrl+wheel burst: `.pf-pdf-page` layout writes (reflows)** | `1500 layout writes (0 CSS transform previews)` | `0 layout writes (15 CSS transform previews)` | `0 layout writes during burst` |
| **Rapid `state-changed` burst (15×): `listAnnotations()` RPCs** | `15 RPCs` | `1 RPC` (`-93.3%`) | `<= 2 RPCs (debounced)` |
| **Dense 2-col 5-page render+text mount (900 items/p)** | `146.39 ms (29.28 ms/p, 900 DOM spans/p)` | `39.23 ms (7.85 ms/p, 0 DOM spans/p)` (`-73.2%`) | `< 80 ms total, 0 DOM spans/p` |
| **2-col left-column selection latency & column leak** | `181.48 ms \| L=100, R_leak=90 (47.4%), maxX=0.912` | `11.02 ms \| L=98, R_leak=0 (0.0%), maxX=0.445` (`-93.9%`) | `0.0% R_leak, maxX <= 0.480` |

### 3B. Real Headless Chromium Metrics (`bench_pdf_chromium.mjs --pages=80 --dpr=2.5 --scale=1.8`)

| Metric | Before (`master` `2fcf81fb`) | After (Post-Merge) | Target Goal |
| --- | --- | --- | --- |
| **Open + Mount (80p, 240 annotations)** | `143 ms` | `169 ms` | `< 120 ms` / `< 200 ms` |
| **DOM Nodes (Open → Scroll → End)** | `8,375 -> 65,164 -> 196,470` | `7,224 -> 7,226 -> 13,855` (`-92.9%` peak) | `< 15,000` steady state |
| **rAF Frame Time P50 / P95 / Max** | `7.00 ms / 48.60 ms / 104.10 ms` | `6.90 ms / 7.20 ms / 142.50 ms` (`P95 -85.2%`) | `P95 <= 16.7 ms` |
| **rAF Frames > 16.7 ms** | `25 / 151 frames (16.6%)` | `2 / 161 frames (1.2%)` | `< 5%` |
| **Long Tasks (`> 50 ms`)** | `1 task (max 70.00 ms, TBT 20.00 ms)` | `1 task (max 51.00 ms, TBT 1.00 ms)` (`TBT -95.0%`) | `0–1 task, TBT <= 5 ms` |
| **JS Heap (Peak / End / Total)** | `5.11 MB / 4.74 MB / 11 MB` | `6.17 MB / 5.77 MB / 8.75 MB` | `<= 10 MB` |
| **Canvas Pixel Memory (Scroll Peak)** | `348.37 MB (9 canvases)` | `91.52 MB (4 canvases)` (`-73.7%`) | `<= 120 MB (<= 5 canvases)` |
| **Canvas Pixel Memory (Zoom Overall Peak)** | `812.82 MB (24 canvases)` | `114.40 MB (5 canvases)` (`-85.9%`) | `<= 150 MB` |
| **Canvas Pixel Memory (After `visibilitychange` hidden)** | `812.82 MB (24 canvases, 0% released)` | `22.88 MB (1 canvas)` (`-97.2%`) | `<= 25 MB (<= 1 canvas)` |
| **Zoom Burst (15×/150ms) Renders & Cancel** | `27 started, 0 cancelled` | `15 started, 9 cancelled` | `stale cancelled` |
| **Zoom Burst CDP `LayoutCount` / `LayoutDuration`** | `46 layouts / 219.83 ms` | `63 layouts / 12.01 ms` (`-94.5%` layout time) | `< 25 ms` |
| **State-Changed Burst (15×) `listAnnotations()`** | `15 calls` | `1 call` (`-93.3%`) | `<= 2 calls` |

### 3C. Existing Host-Impact Scorecard (`perf-benchmark.test.ts` Baseline on `master`)

- **Plugin `onload()`**: `8.96 ms` (budget `< 300.00 ms`)
- **100× collapsed/non-doc switch**: `7.92 ms (0 RPCs)` (budget `< 150.00 ms`)
- **Bases initial render (2,000 papers, chunked 80)**: `261.99 ms` (budget `< 1500.00 ms`)
- **Bases filter update (2,000 papers)**: `4.13 ms` (budget `< 250.00 ms`)
- **Bases surgical checkbox toggle**: `22.57 ms` (budget `< 150.00 ms`)
- **Quick Switcher query (2,000 papers)**: `1.95 ms/query` (budget `< 40.00 ms`)
- **`styles.css` hygiene & size**: `412.6 KB (0 bare *, 0 transition:all)` (budget `< 650 KB`)
- **OCR Workspace render (2,000 papers, 100 visible)**: `79.47 ms` (budget `< 1200.00 ms`)
- **OCR Workspace filter refresh (2,000 papers)**: `133.90 ms` (budget `< 600.00 ms`)
- **PDF overlays full rebuild (100p / 200 anns)**: `49.93 ms` (budget `< 800.00 ms`)
- **PDF overlays surgical single page**: `0.23 ms` (budget `< 120.00 ms`)
- **PDF 100-page cached fulltext search**: `1.52 ms` (budget `< 200.00 ms`)
- **Settings O(1) collision probe (1,000 dirs)**: `0.95 ms` (budget `< 150.00 ms`)
- **Settings Control Center 2× `display()`**: `51.84 ms` (budget `< 800.00 ms`)
- **`main.js` bundle size**: `935.3 KB` (budget `< 1500 KB`)

---

## 4. Baseline Bottleneck Diagnosis (`master`)

1. **Unbounded High-DPI Canvas Allocation (`812.82 MB` peak in Chromium, `348.37 MB` scroll peak)**:
   - `pdf-annotator.ts` reads raw `devicePixelRatio` (`2.5x`) with no DPR ceiling or per-canvas pixel cap, allocating `12.52 Mpx` (`47.78 MB`) for a single A4 page at `2.0x` zoom.
   - `MAX_RENDERED_CANVASES = 9` retains up to 9 canvases during scroll, and during rapid zoom double-buffering + uncancelled renders accumulate up to **24 active canvases (`812.82 MB`)** simultaneously.
   - No `visibilitychange` listener exists, so hiding/backgrounding the Obsidian tab releases `0 MB`.
2. **Zoom Reflow Storm & Uncancelled `RenderTask`s (`1,500` layout writes / `46` Chromium layouts / `219.83 ms`)**:
   - Every Ctrl+wheel event invokes `_syncZoomAndRerender()`, rewriting `style.width` and `style.height` on all 100 `.pf-pdf-page` containers (`15 × 100 = 1,500` writes) and launching overlapping `page.render()` tasks without storing or calling `renderTask.cancel()`.
3. **Un-debounced `paperforge:state-changed` Reloads (`15 -> 15` RPCs)**:
   - Batch agent annotations or rapid sync updates trigger 1:1 `listAnnotations()` RPCs + full overlay/sidebar rebuilds instead of coalescing bursts.
4. **Synchronous 900-Span DOM TextLayer & 2-Column Range Contamination (`196,470` DOM nodes, `47.4%` column leak)**:
   - Creating 900 `<span>` nodes per page synchronously with `measureCtx.measureText` bloats DOM node count to `65k–196k` nodes across an 80-page session.
   - Stream-interleaved 2-column items cause browser DOM `Range` selection on the left column to pull in `47.4%` of right-column tokens (`maxX = 0.912`).

---

## 5. Wave 2027-01 Full-Stack Performance Turbo: Before vs. After

> Branch: `perf/1000x-engine-and-ui-turbo` (base: `fba8c947`). Zero external Rust crates added; all cache layers validate exact mtime/WAL/epoch/OS-watcher signals and pass post-mutation invalidation checks.

### 5A. Full-Stack Rust Daemon (`scripts/dev/bench_full_stack.py`, 1,000-paper dirty vault, `db=14.1 MB`)

- **Binary**: `opt-level = "z"` (`14.28 MB` / `13.62 MiB`) → `opt-level = 2`, `lto = true`, `codegen-units = 1`, `strip = true` (`21.05 MB` / `20.08 MiB`, `+47.4%`; faster than `opt-level = 3` at `22.43 MB` due to smaller instruction cache footprint).
- **End-to-end suite wall time**: `55.35 s` → **`5.68 s`** (**`9.7×`**).
- **Peak RSS**: `37.7 MB` → **`16.4 MB`** (**`-56.5%`**).

| Metric | Cold (Before → After) | Cold Speedup | Warm P50 (Before → After) | P50 Speedup | Warm P95 (Before → After) | P95 Speedup | Invalidation |
| --- | --- | ---: | --- | ---: | --- | ---: | --- |
| `health.scan(deep)` | `837.5 ms → 448.9 ms` | `1.87×` | `848.9 ms → 1.06 ms` | **`797×`** | `1088.4 ms → 1.23 ms` | **`888×`** | PASS |
| `health.scan(fast)` | `49.4 ms → 42.2 ms` | `1.17×` | `50.2 ms → 0.918 ms` | **`54.7×`** | `54.8 ms → 1.24 ms` | **`44.1×`** | PASS |
| `paper.board` | `4.37 ms → 3.94 ms` | `1.11×` | `3.93 ms → 0.762 ms` | **`5.16×`** | `4.51 ms → 1.01 ms` | **`4.44×`** | - |
| `org.tree` | `3.00 ms → 3.23 ms` | `0.93×` | `2.93 ms → 0.748 ms` | **`3.92×`** | `4.27 ms → 0.988 ms` | **`4.32×`** | PASS |
| `search` (FTS5) | `2.74 ms → 2.02 ms` | `1.36×` | `1.95 ms → 0.612 ms` | **`3.19×`** | `2.31 ms → 0.809 ms` | **`2.86×`** | PASS |
| `base-snapshot` | `257.1 ms → 147.8 ms` | **`1.74×`** | `9.24 ms → 7.75 ms` | `1.19×` | `10.0 ms → 8.13 ms` | `1.23×` | PASS |
| `paper-lookup` | `-` | `-` | `1.44 ms → 0.955 ms` | `1.51×` | `1.89 ms → 1.32 ms` | `1.43×` | - |
| `paper-status` | `-` | `-` | `1.83 ms → 1.23 ms` | `1.49×` | `2.61 ms → 1.65 ms` | `1.59×` | - |
| `config.list` | `0.664 ms → 0.588 ms` | `1.13×` | `0.639 ms → 0.433 ms` | `1.48×` | `0.854 ms → 0.619 ms` | `1.38×` | PASS |
| `config.paths` | `1.12 ms → 0.975 ms` | `1.15×` | `0.445 ms → 0.315 ms` | `1.41×` | `0.645 ms → 0.484 ms` | `1.33×` | - |
| `storage.snapshot` | `31.0 ms → 27.5 ms` | `1.13×` | `0.789 ms → 0.697 ms` | `1.13×` | `1.15 ms → 0.939 ms` | `1.22×` | - |
| `daemon.health` (stdio floor) | `-` | `-` | `0.144 ms → 0.128 ms` | `1.12×` | `0.342 ms → 0.248 ms` | `1.38×` | - |

### 5B. Plugin UI, PDF Reader & Client IPC (`perf-benchmark.test.ts` + micro-probes)

- **Bundle size (`main.js`)**: `1715.7 KB` → `1732.8 KB` (`+17.1 KB`, `+1.0%`).
- **`styles.css`**: `665.5 KB` (unchanged; `0` bare `*`, `0` `transition:all`).

| Metric | Before | After | Speedup |
| --- | ---: | ---: | ---: |
| `PaperForgeClient` warm memoized reads (7 methods) | `0.315–7.75 ms` IPC | **`0.00080 ms/read`** (`0` RPCs) | **`>390×–9,600×`** |
| Bases surgical checkbox toggle (5,000 papers) | `6.10 ms` | **`0.15–0.18 ms`** | **`34×–41×`** |
| Bases surgical checkbox toggle (2,000 papers) | `8.12 ms` | **`0.64 ms`** | **`12.7×`** |
| PDF overlays full rebuild (100p / 200 anns) | `18.07 ms` | **`1.72 ms`** | **`10.5×`** |
| Bases filter update (5,000 papers) | `5.59 ms` | **`1.81 ms`** | **`3.1×`** |
| Bases filter update (2,000 papers) | `3.31 ms` | **`1.41 ms`** | **`2.3×`** |
| Bases initial render (2,000 papers, virtualized 34 rows) | `167.93 ms` | **`79.83 ms`** | **`2.1×`** |
| Bases initial render (5,000 papers, virtualized 34 rows) | `94.69 ms` | **`49.72 ms`** | **`1.9×`** |
| PDF overlays surgical single page | `0.36 ms` | **`0.27 ms`** | **`1.3×`** |
| Dense 2-col 5-page render+text mount (900 items/p) | `23.29 ms` | **`17.26 ms`** | **`1.35×`** |
| Raw 100-page substring search (in-memory scan) | `1.46 ms` (full test w/ DOM) | **`0.0049 ms`** (scan only) | **`~298×`** |
| `NdjsonStreamParser.feed()` 5.0 MB multi-chunk (80×64 KB) | O(N²) concat+split | **`4.55 ms`** (O(N) `indexOf`) | linear |

### 5C. Honest Physical Floors

- Windows `--stdio` pipe + JSON framing floor (`daemon.health`) is **`~0.13 ms`** per RPC round-trip; `base-snapshot` warm (`7.75 ms`) is dominated by serializing/escaping ~1 MB of JSON across stdio. Client-side memoization (`PaperForgeClient`) bypasses this round-trip completely (`0.00080 ms/read`) for repeated UI reads while still invalidating synchronously on every mutating RPC or `paperforge:state-changed` push event.
- Cold disk scans (`health.scan(deep)` cold `448.9 ms`, `storage.snapshot(refresh=true)` `27.5 ms`), first-time SQLite builds, and external OCR/network calls remain bounded by SSD/OS/network latency and are therefore accelerated by `1.1×–1.9×` via multi-core `std::thread::scope` and `prepare_cached` transactions rather than artificial shortcuts.
