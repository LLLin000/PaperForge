# PaperForge Architecture

> Maintainer-facing documentation covering the control/data/retrieval planes, provider seams, module-boundary gates, key design decisions, and extension points.
>
> **Last updated:** 2026-12-25 | **Version:** v2.1 | **Target audience:** maintainers and contributors

---

## Table of Contents

1. [System Overview](#system-overview)
2. [Control Plane & Privacy Boundary](#control-plane--privacy-boundary)
3. [Data Flow & V3 OCR Contract](#data-flow--v3-ocr-contract)
4. [Retrieval & Pluggable Embedding Plane](#retrieval--pluggable-embedding-plane)
5. [Directory Structure](#directory-structure)
6. [Module Boundaries & Architecture Gates](#module-boundaries--architecture-gates)
7. [Diagnostics & Troubleshooting](#diagnostics--troubleshooting)
8. [Commands Package](#commands-package)
9. [Design Decision Records (ADR)](#design-decision-records-adr)
10. [Multi-Repo Ecosystem & Release Policy](#multi-repo-ecosystem--release-policy)
11. [Extension Points](#extension-points)

---

## System Overview

PaperForge is a local-first literature workflow that bridges Zotero (reference management) and Obsidian (knowledge management) for medical researchers. Following **ADR-024 (Full Zero-Python Rust Core Cutover)**, its architecture runs with **zero Python runtime dependencies** by combining a native Rust daemon, standalone Rust companion binaries, a typed Obsidian thin client, and zero-dependency agent skills:

- **Control & Data Core (`crates/paperforge-daemon/`, `crates/paperforge-reconstruct/`, `paperforge/plugin/src/client/`)**: The Obsidian plugin (`PaperForgeClient` in `paperforge/plugin/src/client/paperforge-client.ts`) communicates exclusively over JSON-RPC + duplex NDJSON streaming with the single-binary native Rust `paperforge-daemon` (`~4–6 MB` RSS, `< 2ms` control/query fast-path). `paperforge-daemon` owns schema-v2 `paperforge.json`, Zotero sync, EasyScholar `.cc` 4-layer anti-ban metrics, unified SQLite `paperforge.db` (`papers`, FTS5, `org_folders`/`org_memberships`, annotations, memory cards), native `ocr` orchestration (`OCR -> build_memory_db -> maybe_trigger_auto_embed`), Day-1 `:meta_abstract` local ONNX embedding, TF-IDF `related`, and MCP server surfaces.
- **Standalone Rust Companion Binaries (`~/.paperforge/bin/`)**: Heavy compute engines ship as pinned, SHA-256-verified native companion binaries managed by `companion-bins.ts` — `paperforge-ocr-rs v0.2.1` (R0–R4 parity-verified Rust OCR engine replacing legacy 42.7K-line Python V3 OCR), `paperforge-embed v0.2.0` (`potion-multilingual-128M` local ONNX sidecar), `paperforge-trans v0.4.3` (bilingual PDF translation), and `paperforge-fetch v0.1.5` (OA/TDM/WebVPN fulltext fetcher).
- **Retrieval & Pluggable Embedding Plane (`crates/paperforge-daemon/src/{query_ops,index_ops,sync_ops}.rs`)**: Unified SQLite + FTS5 metadata/body retrieval (`paperforge.db`) combined with Day-1 `:meta_abstract` + post-OCR fulltext vector search (local ONNX via `paperforge-embed` or remote OpenAI-compatible APIs) and Title+Abstract TF-IDF `related` scoring.
- **Agent Layer (`paperforge/skills/paperforge/`)**: Interactive cognitive workflows (`/pf-deep`, `/pf-paper`, retrieval routing via `query-plan`) operate strictly over daemon/CLI contracts and zero-dependency stdlib helpers (`pf_deep.py`, `pf_bootstrap.py`). Workers never trigger Agents, and Agents never mutate underlying SQLite/OCR stores directly.

---

## Control Plane & Privacy Boundary

- **Zero-Python Native Daemon Supervision (`paperforge/plugin/src/services/native-daemon.ts`, `companion-bins.ts`)**: The plugin downloads and SHA-256-verifies the platform-matched `paperforge-daemon` binary + companion binaries into `~/.paperforge/bin/`. No local Python interpreter, `uv`, or virtualenv provisioning is required (superseding the ADR-019 managed Python runtime pointer).
- **Unified Capability Probes & Honest Diagnostics**: Native daemon probes (`daemon.health`, `probe`, `native.provider.test`, `native.fetch.diagnostics`) synthesize semantic read models consumed by Dashboard and Settings views with zero fake-green states (`D-8`).
- **Declarative Action & Dry-Run Contracts**: Destructive or network-bound operations (such as Base `建立索引` via `ocr --dry-run --json` -> native `ocr`) emit typed confirmation plans before execution; raw shell command strings never cross the wire.
- **Support & Issue Egress Redaction**: User-facing support diagnostics and GitHub issue drafts (`PublicSupportReport` in `paperforge/plugin/src/primitives.ts` and `PublicIssueDraft` in `paperforge/plugin/src/views/modals.ts`) allowlist structured public fields (known OCR reason codes, bounded counts, static labels) and redact local paths, tokens, paper titles, PDF filenames, and raw stderr/stage logs.

---

## Data Flow & V3 OCR Contract

The complete pipeline flows from Zotero exports to Obsidian notes and retrieval stores through deterministic, resumable stages:

```text
+----------+     Better BibTeX      +-----------------------------------+
|  Zotero  |  ------------------->  | <system_dir>/PaperForge/exports/  |
| Library  |     auto-export        | library.json                      |
+----------+                        +-----------------+-----------------+
                                                      |
                                              paperforge sync
                                                      v
+-----------------------------------+  +-----------------------------------+
| <resources_dir>/<literature_dir>/ |  | <system_dir>/PaperForge/indexes/  |
| <KEY> - <Title>.md (Formal Notes) |  | formal-library.json (v2 envelope) |
+-----------------------------------+  +-----------------+-----------------+
                                                         |
                                      paperforge ocr run / action ocr.run
                                                         v
+-------------------------------------------------------------------------+
| <system_dir>/PaperForge/ocr/<KEY>/                                      |
|   raw/                  source_metadata.json, raw_meta.json              |
|   canonical/            blocks.raw.jsonl (provider-normalized truth)    |
|   structure/            blocks.structured.jsonl, figure_inventory.json, |
|                         table_inventory.json, reader_figures.json       |
|   render/               fulltext.md, render-map.json,                   |
|                         render.consistency.json, materialization...json |
|   assets/               cropped figure & table images                   |
|   health/               ocr_health.json                                 |
|   index/                structure-tree.json, role-index.json,           |
|                         result-hash.txt (atomic publication gate)       |
|   meta.json, fulltext.md (compat projection)                            |
+------------------------------------+------------------------------------+
                                     |
              paperforge memory build + paperforge embed build
                                     v
+-------------------------------------------------------------------------+
| <system_dir>/PaperForge/indexes/paperforge.db                           |
|   papers + paper_fts (FTS5) + body_units / body_units_fts               |
|   object_units + vec_body / vec_objects / vec_fulltext (sqlite-vec)     |
+-------------------------------------------------------------------------+
```

### Pluggable OCR Provider Seam (`paperforge/providers/`)

- `paperforge/providers/base.py` defines the runtime-checkable `OCRProvider` protocol (`submit_pdf`, `poll_job`, `parse_result`) and `ProviderStatus`.
- `paperforge/providers/__init__.py` exposes `resolve_ocr_provider(provider_name)` and inbound schema helpers (`extract_paddleocr_result_url`, `iter_paddleocr_page_results`, `parse_paddleocr_page_blocks`, `parse_paddleocr_raw_blocks`).
- `paperforge/worker/ocr_blocks.py` and `paperforge/worker/ocr.py` normalize vendor responses exclusively through the provider boundary before writing `canonical/blocks.raw.jsonl`.

### V3 OCR Pipeline Stage Contract

The V3 derived pipeline (enabled by default; `OCR_PIPELINE_V3=0` reverts to legacy order) executes a strict contract sequence because downstream stages consume candidate and ownership fields stamped by earlier ones:

```text
raw blocks
  → build_structured_blocks(..., normalize_mode="seed_only")   # seed_role + signatures
  → pre_match_normalize                                        # shadow role_candidate
  → run_association_stage (ocr_object_stage.py)                # figures, bio cleanup, tables, conflicts
  → post_match_normalize                                       # tail settlement + role commit
  → commit_object_roles / apply_object_writebacks              # _object_owner_id + figure_inner_text
  → write inventories & blocks.structured.jsonl
  → extract_and_write_objects                                  # bbox-expanded image/table crops
  → render_fulltext_markdown & write_render_outputs            # fulltext.md + render.consistency.json
  → publish_ocr_result_hash                                    # clear result-hash.pending gate
```

Heavy native libraries (`pymupdf`, `PIL`, `torch`, `chromadb`, `pdfplumber`) are strictly lazy-loaded inside worker functions (enforced by `tests/test_import_weight.py` and `check_module_graph.py` R4) so Windows multiprocessing spawn never imports them at module load time.

### Stage-by-Stage Overview

| Stage | Primary Command / Module | Inputs | Authoritative Outputs |
|-------|--------------------------|--------|-----------------------|
| **1. Export** | Better BibTeX | Zotero items | `exports/library.json` |
| **2. Sync** | `paperforge sync` | `library.json` | `indexes/formal-library.json`, Formal Notes |
| **3. OCR Raw** | `paperforge ocr run` | Source PDF via `pdf_resolver.py` | `canonical/blocks.raw.jsonl`, `raw/` |
| **4. OCR Derived** | `paperforge ocr rebuild` / `ocr_rebuild.py` | `blocks.raw.jsonl`, `source_metadata.json` | `structure/`, `assets/`, `render/`, `index/result-hash.txt` |
| **5. Memory Substrate** | `paperforge memory build` | `formal-library.json`, published OCR `index/` + `structure/` | `indexes/paperforge.db` (FTS5 + structural units) |
| **6. Vector Index** | `paperforge embed build` | `body_units`, `object_units` | `vec_*` virtual tables in `paperforge.db` |

---

## Retrieval & Pluggable Embedding Plane

All embedding operations route through `paperforge/embedding/providers/__init__.py`:

- `check_embedding_provider_prereqs(vault)` verifies runtime dependencies for the configured `vector_db_provider_type` (`openai_sdk` checks `openai`; `requests` checks `requests` and does not require `openai`).
- `resolve_embedding_provider(vault, default_cls=...)` instantiates `paperforge.embedding.providers.openai_compatible.OpenAICompatibleProvider` or `paperforge.embedding.providers.requests_fallback.OpenAICompatibleProvider` uniformly across `preflight.py`, `builder.py`, `dim_detect.py`, and `search.py`.

---

## Retrieval Architecture

PaperForge 的检索系统分两层：**工作流意图**（由 Agent molecule 编排）和 **检索意图**（由 query-plan 规划）。

```
用户工作流意图
├── read_known_paper
├── discover_papers
├── find_supporting_evidence
├── deep_analyze_paper
└── capture_project_knowledge
        ↓
检索意图（query-plan 分类）
├── locate    — 定位一篇已明确的论文
├── discover  — 发现一批相关论文
└── content   — 查找正文中的事实、参数、方法或证据
        ↓
CLI 执行器
├── paper-context [--structure]
├── search
└── retrieve [--deep] [--paper KEY]
```

### 合约要点

1. **query-plan 是唯一的检索规划器。** Agent 不自行选择检索策略。query-plan 返回 `primary` + 最多一个 `fallback`。
2. **最多一次 fallback。** primary 零结果时才触发 fallback。scope=paper 时不执行 fallback。
3. **StructureTree** 是章节导航地图，不是全文内容替代品。`paper-context --structure` 返回论文的章节树（node_id、parent_id、path、depth、page_span），用于确定 evidence 所在章节；同时返回用户在内置 PDF 批注器留下的 `user_annotations`（`questions` 与 `highlights`）。
4. **Evidence 由结构化字段判定。** `source_kind=body` + `structure_resolved=true` = 可靠正文证据；`source_kind=object` = 图表证据。
5. **全并集混合检索（BM25 ∪ Vector）。** `retrieve --deep` 对 FTS5 BM25 与 `vec_body` / `vec_objects` 执行并集融合与元数据水合，不会因单一 BM25 命中而截断纯语义向量结果，亦可在未构建向量索引时回退到 BM25 检索。
6. **Agent 只理解 CLI contract。** 不接触 vec0、FTS5、embedding、SQLite 等存储层实现。

### 简化过程

v1.5 用三个检索意图取代了旧版的 L4 gateway 系统（content-discovery、scoped-fetch、paper-lookup、paper-navigation）。
旧 gateway 命令保留向后兼容，但 Agent 不再使用。

## Directory Structure

PaperForge uses structured directories under the Obsidian vault root. All paths are configured in schema-v2 `paperforge.json` and resolved through `paperforge/config.py` (`load_config` / `resolve_paths`, see [ADR-001](#adr-001-config-precedence)). Fresh setups default `system_dir` to hidden `.paperforge` (keeping tens of thousands of OCR JSONL/markdown intermediates invisible to Obsidian's file scanner), while legacy `System/PaperForge` vaults remain supported and can migrate in place via `paperforge migrate-storage`. Internal `fulltext.md` stays inside the engine directory; user-facing visual crops materialize as `<workspace>/assets/<KEY>_figure_NNN.jpg` / `<KEY>_table_NNN.jpg` and non-destructive PDF highlights/crops persist in `<workspace>/annotations.jsonl` (+ SQLite `paper_annotations`).

```text
{vault_root}/
|-- <resources_dir/>                          # User data and notes (indexed by Obsidian)
|   |-- <literature_dir/>                     # Formal literature notes & per-paper workspaces
|       |-- <domain>/
|           |-- ABCDEFG - Paper Title/
|               |-- ABCDEFG - Paper Title.md  # Formal note + ## 精读 + ![[ABCDEFG_figure_001.jpg]]
|               |-- annotations.jsonl         # Non-destructive Zotero-style PDF sidecar annotations
|               |-- assets/
|                   |-- ABCDEFG_figure_001.jpg  # Unique key-prefixed figure crop (collision-free)
|                   |-- ABCDEFG_ann_xxx.jpg     # PDF area selection screenshot crop
|
|-- .paperforge/ (or <system_dir>/PaperForge/) # Engine artifacts hidden from Obsidian indexer
|   |-- exports/
|   |   |-- library.json                      # Zotero BBT auto-export
|   |-- indexes/
|   |   |-- formal-library.json               # Canonical asset index (v2 envelope)
|   |   |-- paperforge.db                     # SQLite FTS5 + retrieval units + vec0 + paper_annotations
|   |-- ocr/
|       |-- ABCDEFG/                          # One OCR store per zotero_key
|           |-- raw/                          # source_metadata.json, raw_meta.json
|           |-- canonical/blocks.raw.jsonl
|           |-- structure/                    # blocks.structured.jsonl, figure/table inventories
|           |-- render/                       # internal machine fulltext.md, render.consistency.json
|           |-- assets/                       # source figure/table crops (syncs to workspace/assets/)
|           |-- health/ocr_health.json
|           |-- index/                        # structure-tree.json, role-index.json, result-hash.txt
|           |-- meta.json
|           |-- fulltext.md                   # Internal machine projection (hidden from user workspaces)
|
|-- Zotero/storage/                           # External or vault-local Zotero PDF attachments
|
|-- .agents/skills/paperforge/                # Deployed PaperForge agent skill
|-- paperforge.json                           # Canonical schema-v2 configuration
|-- .env                                      # Local secrets/overrides (never exported by diagnostics)
```

### Directory Rationale

| Directory | Purpose | Generated By | Modified By |
|-----------|---------|--------------|-------------|
| `<resources_dir>/<literature_dir>/` | Formal notes (`<KEY>.md`), per-paper `annotations.jsonl`, unique `<KEY>_*.jpg` crops | `paperforge sync`, PDF Annotator (`PaperForgePdfView`) | Agent (writes `## 精读`), User |
| `.paperforge/exports/` | Better BibTeX JSON export | Zotero + BBT | Read-only for PaperForge |
| `.paperforge/indexes/` | Canonical asset index + SQLite FTS5/`vec0`/`paper_annotations` database | `paperforge sync`, `memory build`, `embed build` | Python backend only |
| `.paperforge/ocr/` | Normalized raw OCR, V3 structured blocks, internal machine `fulltext.md` (hidden from Obsidian) | `paperforge ocr`, `ocr rebuild` | Read-only for Agent / OCR Workspace diagnostic preview |
| `<zotero_data_dir>/` | Vault-local or external Zotero data directory (`storage/`) | User (setup step) | Read-only for PaperForge |

---

## Module Boundaries & Architecture Gates

Module boundaries are enforced in automated CI (`L0 static` + Python/Plugin suites) rather than convention alone:

| Gate | Tool / Test | What It Enforces |
|------|-------------|------------------|
| **Module Graph & Layering** | `scripts/check_module_graph.py --check` (`tests/test_module_graph.py`) | **R1** zero import cycles (`rings: []`); **R2/R2b** no cross-module `_private` access (aliased or local-shadowed) outside shrinking frozen ratchet; **R3** zero `worker/ -> commands/` or `worker/ -> plugin/` violations (`layer_violations: {}`); **R4** no new top-level heavy imports (`torch`, `chromadb`, `fitz`, `pymupdf`, `pdfplumber`, `PIL`). |
| **Worker Import Weight** | `tests/test_import_weight.py` | Subprocess check proving importing `paperforge.worker.ocr` never pulls in `torch`, `chromadb`, `pdfplumber`, `fitz`, `pymupdf`, or `PIL`. |
| **Cross-Layer Contract Audit** | `paperforge/architecture_audit/` (`docs/architecture-audit-2026-08-06/build_audit.py --check`) | Python AST + TypeScript AST collectors verifying single mutation/publication authorities, read-only query surfaces, cooperative stop authority, and display-only version restore. |
| **Plugin Transport Ratchet** | `tests/test_architecture_boundaries.py` & plugin Vitest | `PaperForgeClient` owns all subprocess spawns and error redaction; UI views consume typed DTOs only. |
| **CI Shard Partition** | `scripts/ci_shard.py --write` (`tests/test_ci_shard_map.py`, `tests/test_ci_coverage_contract.py`) | Ensures every tracked test file is covered by the merge gate without blind spots. |

---

## Diagnostics & Troubleshooting

PaperForge provides layered read-only diagnostic surfaces before mutating vault artifacts:

1. **System & Environment Health (`paperforge probe all --json`)**: Queries the 6 modular probes in `paperforge/probes/` (`installation`, `library`, `ocr`, `memory`, `help`, `maintenance`) to inspect managed runtime status, config validity, index health, and pending repairs without side effects.
2. **Per-Paper End-to-End Bottleneck Locator (`paperforge inspect <query> [--json]`)**: Implemented in `paperforge/commands/inspect_paper.py`. Resolves a paper by `zotero_key`, `citation_key`, `DOI`, title, or OCR directory and reports structured status across all 6 stages (`source`, `lineage`, `ocr`, `objects_and_render`, `memory`, `vectors`) plus actionable remediation commands. Opens `paperforge.db` strictly via SQLite `?mode=ro` URI when present and leaves the vault byte-identical.
3. **OCR Provider Connectivity (`paperforge ocr doctor [--live]`)**: Verifies OCR endpoint reachability and response parsing.
4. **Offline V3 Stage Debugger (`python scripts/dev/ocr_rebuild_paper.py --dump-stages-only --ocr-dir <ocr_root> <KEY>`)**: Replays the 5 in-memory V3 structural stages (`1_seed_roles` → `2_pre_match_normalize` → `3_object_matching` → `4_post_match_normalize` → `5_object_writebacks`) from `canonical/blocks.raw.jsonl` and emits role counts and block-level state transitions to `stages_summary.json`.

---

### Render Reconciliation and R/P Authority

The render reconciliation layer is an independent post-render consumer. It reads existing OCR inventory, render artifacts, materialization provenance, audit output, and optional PDF evidence. It does not modify the preceding OCR or front-render modules (`ocr_figures.py`, `ocr_objects.py`, `ocr.py`, `ocr_rebuild.py`, or `ocr_render.py`).

```text
existing OCR/render output
        ↓
render audit
        ↓
R/P reconciliation report
        ├── R exact plans → isolated staging → manifest-gated promote-r
        ├── P proposals → human review → accept-proposal
        └── blocked identity/ownership/source cases
```

The authority boundary is deliberate:

- Duplicate canonical `figure_id` occurrences, cross-canonical `(page, block_id, normalized_bbox)` claims, duplicate provenance paths, malformed provenance, and unavailable fulltext sources are blocked. Reconcile never chooses a winner or merges `table_html` into a figure.
- R promotion is relationship-exact: it verifies identity, ordered refs, ownership, source snapshot, staged outputs, destination CAS, journal recovery, and post-audit rollback. Recovery accepts only journal schema 2, transaction paths under `.paperforge-r-promotion/<32-hex-id>`, shared allowlisted destinations (`assets/figures/*.jpg`, `render/figures/*.md`, `render/materialization.provenance.json`, plus P-only `structure/figure_inventory.json` and `render/reconciliation.proposals.json`), in-transaction integer `.bak` files, and non-symlink raw path components; unsafe paths fail closed. It does not prove semantic figure coverage.
- A committed promotion never rolls back because the final report refresh or cleanup fails. `state=committed` recovery does not require backups, best-effort cleans the transaction directory, and removes the journal while preserving production. Normal promotion catches cleanup `OSError` after the commit marker and returns `committed=true, cleanup=pending` with `cleanup_error`, leaving the journal for the next recovery. A report that writes successfully but returns audit `state=FAILED` is surfaced as `report_refresh=written` plus `report_audit_state=FAILED`; refresh exceptions/non-object results use `report_refresh=failed`. The shared `write_render_outputs` boundary handles automatic audit exceptions fail-closed by atomically replacing any prior consistency report with `state=FAILED`; if replacement fails, it attempts to remove the prior report rather than leave it as current.

- P acceptance is the sole authority action that may create a reviewed canonical figure. It requires the caller-supplied SHA-256 of the exact reviewed `final-plan.json`, then revalidates that plan's live snapshot, exact staged paths, plan-owned member refs, unique canonical identity/asset ownership, and valid staged image/Markdown. It uses the same paper lock, schema-v2 journal, destination CAS, atomic writes, rollback-before-commit, committed-cleanup recovery, provenance merge, and post-audit/report-refresh boundary as R. It may update only the accepted figure's canonical inventory row, JPG, Markdown, materialization provenance, and proposal report; it never changes OCR blocks, source PDFs, asset indexes, `meta.json`, or user-authored notes.
- An existing image is not considered authoritative merely because it exists. Missing, ambiguous, unreadable, or mismatched materialization provenance is surfaced as `R_CONTENT_UNVERIFIED` and cannot be promoted or treated as an exact repair.
- Fulltext reconciliation requires a valid canonical figure inventory. Missing, unreadable, non-object, non-list, or malformed authority rows produce `F0_CANONICAL_AUTHORITY_UNAVAILABLE`, set `mutation_blocked`, and emit no patches.
- P remains a human-authority action, not an automatic consequence of a dry-run. `render reconcile --json` exposes each staged plan's `final_plan_hash`; acceptance may create the canonical object only when the supplied hash selects the exact reviewed plan bytes (identical duplicate bytes use a stable path tie-break) and its live authority checks pass. Bounded-slot anchors derive from unique, non-conflicted `main` rows.
- `render reconcile` is staging-only. `render promote-r` requires explicit object IDs or `--all`; production batch rollout is a separate owner gate.
Current known limits are part of the contract: semantic figure-coverage suspects remain diagnostic and never auto-repaired; no bbox/pixel ratio establishes that a panel was not absorbed by `table_html`. Fulltext duplicate canonical identities and unavailable fulltext authority block all patches rather than allowing a partial mutation.

The Reconcile mutation engine is **FROZEN** under the extension contract (`docs/RECONCILE-EXTENSION-CONTRACT.md`). Future detectors must remain read-only finding producers without implementing private execution paths. The system's cross-layer integration follows the 5 backend contracts and 6 product projection domains documented in `docs/BACKEND-FRONTEND-CONTRACT-MAPPING.md`.
---



## Commands Package

### Why `paperforge/commands/`?

In v1.1 and earlier, CLI commands were implemented directly in `cli.py` or invoked through the legacy `literature_pipeline.py` script. This created three problems:

1. **Code duplication**: The same sync logic existed in the CLI path and the worker script path.
2. **Test fragility**: CLI tests had to patch `sys.path` and mock imports differently from worker tests.
3. **Agent divergence**: Agent commands (`/pf-deep`) could not reuse CLI logic because the CLI was tightly coupled to `argparse`.

In Phase 9 (v1.2), we extracted shared command logic into `paperforge/commands/` — a package where each module implements a single command as a pure function taking an `args` namespace. Both the CLI (`cli.py`) and Agent skills import from this package.

### Registry Pattern

The `commands/__init__.py` exposes a registry for dynamic dispatch:

```python
# paperforge/commands/__init__.py
_COMMAND_REGISTRY: dict[str, str] = {
    "sync":   "paperforge.commands.sync",
    "ocr":    "paperforge.commands.ocr",
    "deep":   "paperforge.commands.deep",
    "repair": "paperforge.commands.repair",
    "status": "paperforge.commands.status",
}

def get_command_module(name: str):
    """Dynamically import a command module by name."""
    import importlib
    module_path = _COMMAND_REGISTRY.get(name)
    if module_path is None:
        raise ValueError(f"Unknown command: {name}")
    return importlib.import_module(module_path)
```

### Command Module Structure

Each command module follows a uniform contract:

```python
# paperforge/commands/sync.py
import argparse

def run(args: argparse.Namespace) -> int:
    """Execute the command. Returns exit code (0 = success)."""
    # 1. Resolve inputs from args namespace
    vault = getattr(args, "vault_path", None)
    cfg = getattr(args, "cfg", {})

    # 2. Import worker functions (with fallback for test patching)
    run_selection_sync = _get_run_selection_sync()

    # 3. Execute business logic
    if getattr(args, "selection", False) or not getattr(args, "index", False):
        run_selection_sync(vault)
    if getattr(args, "index", False) or not getattr(args, "selection", False):
        run_index_refresh(vault)

    return 0
```

### CLI Integration

`cli.py` dispatches to command modules after resolving the vault and loading config:

```python
# paperforge/cli.py (excerpt)
if args.command == "sync":
    from paperforge.commands import sync
    return sync.run(args)

if args.command == "status":
    from paperforge.commands import status
    return status.run(args)

if args.command == "deep-reading":
    from paperforge.commands import deep
    return deep.run(args)
```

### Agent Integration

Deployed skills in `.agents/skills/paperforge/` call documented `paperforge` CLI JSON contracts (`query-plan`, `paper-context`, `search`, `retrieve`, `inspect`) rather than mutating vault stores or SQLite directly.

### Backward Compatibility

Old command names (`selection-sync`, `index-refresh`, `ocr run`) are mapped to the new unified commands in `cli.py`:

```python
if args.command == "selection-sync":
    from paperforge.commands import sync
    args.selection = True
    args.index = False
    return sync.run(args)
```

---

## Design Decision Records (ADR)

### ADR-001: Config Precedence & Fail-Closed Authority

**Status:** Accepted (updated v2.0)
**Phase:** 1 (Foundation) -> Config v2 (#142)
**Context:** PaperForge needs to support multiple configuration sources: built-in defaults, schema-v2 `paperforge.json`, process environment variables, and explicit invocation overrides, while refusing silent guesses or secret fields in config files.
**Decision:** Python (`paperforge/config.py:load_config`, `resolve_paths`) is the sole config parser, validator, and writer, enforcing four deterministic precedence levels:

1. **Built-in defaults** (`FIELD_SPECS`)
2. **`paperforge.json`** (schema v2 nested `vault_config` + top-level scalar fields)
3. **Process environment variables** (`PAPERFORGE_*`, `VECTOR_DB_*`, `PADDLEOCR_*`, `ZOTERO_DATA_DIR`)
4. **Explicit invocation overrides**

Missing, corrupt, legacy (`config.migration_required`), future-schema, or secret-bearing configs fail closed. `paperforge_paths()` and `load_vault_config()` delegate to `resolve_paths()` and `load_config()`.
**Consequences:**
- (+) Predictable fail-closed resolution shared across CLI, workers, probes, and actions.
- (+) No secret leakage into `paperforge.json`; credentials are managed separately via `auth`.
- (+) Testable via explicit overrides without mutating global state.

---

### ADR-002: Pipeline Split into Worker/Agent

**Status:** Accepted
**Phase:** 1 (Foundation)
**Context:** The original prototype mixed automated tasks (sync, OCR) with interactive tasks (deep reading) in a single script. This made it unclear what ran automatically vs. what required human judgment.
**Decision:** Split the system into two layers:
- **Worker layer**: Automated, deterministic, CLI-triggered. Handles mechanical tasks.
- **Agent layer**: Interactive, reasoning-driven, user-triggered. Handles cognitive tasks.

Workers never trigger Agents, and Agents never trigger Workers. The handoff point is the formal note frontmatter: users set `do_ocr: true` or `analyze: true`, then run the appropriate worker or agent command.
**Consequences:**
- (+) Clear mental model: users understand what runs automatically vs. on demand.
- (+) Isolated failure domains: an OCR failure cannot corrupt an Agent's analysis.
- (+) Agent independence: users can skip automation and trigger deep reading manually.
- (-) Requires user to run multiple commands instead of a single "do everything" button.

---

### ADR-003: OCR Async with State Machine

**Status:** Accepted
**Phase:** 2 (OCR Integration)
**Context:** PaddleOCR API calls are asynchronous and may take minutes for large PDFs. The system must handle pending, processing, completed, and failed states without blocking the user.
**Decision:** Track OCR status through a finite state machine (`pending` -> `processing` -> `done`/`failed`) persisted in two places:
1. Per-paper `meta.json` in `<system_dir>/PaperForge/ocr/<key>/`
2. Per-paper `ocr_status` field in the formal note frontmatter

The `paperforge ocr` command scans all formal notes for `do_ocr: true` and `ocr_status != done`, uploads PDFs, and updates both persistence layers. The `paperforge deep-reading` command checks `ocr_status == done` before listing a paper as "ready."
**Consequences:**
- (+) Resilient to crashes: status is persisted, not in-memory.

---

### ADR-003a: OCR Reading Order — Layered Pipeline

**Status:** Proposed (May 2026)
**Phase:** OCR Improvement

**Context:** The original `paperforge/worker/ocr.py` bundled block normalization, figure/caption grouping, body-width estimation, embedded-media suppression, column reordering, and markdown emission into one file with intertwined responsibilities. Fixes to one page class often regressed others because rules were not separated by decision responsibility.

**Decision:** Refactor OCR processing into explicit layers, treating PaddleOCR output as the primary structural prior with PaperForge rules as confidence-aware local corrections.

Layer responsibilities:

| Layer | Module | Role |
|-------|--------|------|
| Normalization | `ocr_normalize.py` | Text cleanup, bbox normalization, raw provenance |
| Role Assignment | `ocr_roles.py` | Assign document roles (`section_heading`, `body_paragraph`, `figure_caption`, etc.) with Paddle labels as priors |
| Body Spine | `ocr_body_spine.py` | Extract body-text candidates; exclude figures, captions, references from body ordering |
| Layout Zones | `ocr_layout.py` | Detect local 1/2/3-column regimes per zone (not per page); build body reading order |
| Attachment | `ocr_attach.py` | Bind captions to media; attach non-body objects to body spine anchors |
| Emission | `ocr_emit.py` | Serialize ordered spine + attachment graph into markdown |

Design principles:

- PaddleOCR `block_order`, labels, and local grouping are the default prior
- PaperForge rules only override when contradiction evidence is strong
- Low-confidence decisions degrade conservatively (preserve OCR prior)
- Section headings are first-class structural signals, not subject to media suppression
- Fallback: when model and rules disagree without decisive evidence, preserve OCR order

**Consequences:**

- (+) Failures are diagnosable by layer: role, spine, regime, ordering, or attachment
- (+) Mixed-regime pages (body + figure + caption) no longer break body flow
- (-) Increased module count requires fixture-driven regression matrix before rollout
- (+) Idempotent: re-running `paperforge ocr` skips already-done papers.
- (+) Observable: users can check status without re-running the worker.
- (-) Requires dual persistence: `meta.json` and formal note frontmatter must stay in sync.

---

### ADR-004: Base Views Config-Aware

**Status:** Accepted
**Phase:** 3 (Base Views)
**Context:** Obsidian Base views (`.base` files) provide a database-like UI for formal notes. Hardcoded paths in Base views break when users customize their directory structure.
**Decision:** Generate Base views from Jinja2 templates at setup time, injecting resolved paths from `paperforge_paths()`. Templates live in `paperforge/templates/bases/` and are rendered into `<base_dir>/` with user-configured directory names substituted.
**Consequences:**
- (+) Base views work out of the box regardless of directory configuration.
- (+) Users can customize paths in `paperforge.json` without breaking views.
- (+) Template-based generation is easier to maintain than static files.
- (-) Requires template maintenance when new fields are added to formal notes.

---

### ADR-005: Deep Reading Three-Pass

**Status:** Accepted
**Phase:** 4 (Deep Reading)
**Context:** Deep reading of academic papers is a skill. The system needs a structured method that ensures comprehensive understanding without overwhelming the user.
**Decision:** Adopt S. Keshav's three-pass method, implemented as three distinct phases in `/pf-deep`:

1. **Pass 1 — Overview (5-10 minutes):** Scan title, abstract, headers, conclusions. Identify paper type, context, and contribution.
2. **Pass 2 — Content:** Read figures, tables, and methodology in detail. Reconstruct the author's argument.
3. **Pass 3 — Critical:** Evaluate assumptions, limitations, and relevance to the reader's own research. Generate迁移思考 (transfer thinking).

Each pass produces structured Markdown output inserted into the formal note under `## 精读`.
**Consequences:**
- (+) Research-backed methodology ensures consistent analysis quality.
- (+) Structured output makes notes searchable and comparable.
- (+) Three passes naturally bound Agent context window usage.
- (-) Requires OCR completion (Pass 2 needs figures/tables).

---

### ADR-006: Fixture-Based Smoke Tests

**Status:** Accepted
**Phase:** 5 (Testing)
**Context:** Integration tests for a literature pipeline require realistic inputs: Zotero JSON, PDFs, and Obsidian vault structures. Generating these dynamically in every test run is slow and non-deterministic.
**Decision:** Commit deterministic test fixtures to `tests/sandbox/` and `tests/fixtures/`:
- `library.json` fixtures with known Zotero items
- Minimal PDF fixtures for OCR testing
- Complete vault structures generated by `generate_sandbox.py`

Smoke tests (Phase 8) use these fixtures to validate end-to-end behavior without requiring a live Zotero instance or PaddleOCR API key.
**Consequences:**
- (+) Tests run offline and in CI without external dependencies.
- (+) Deterministic: same input always produces same output.
- (+) Fast: no network calls, no PDF generation during test runs.
- (-) Fixtures must be updated when data formats change.
- (-) Repository size increases with binary fixtures.

---

### ADR-007: CLI/Worker Consistency

**Status:** Accepted
**Phase:** 6 (CLI Hardening)
**Context:** Early versions had path resolution logic duplicated between `literature_pipeline.py` and the CLI wrapper. Changes to one often broke the other.
**Decision:** Extract shared path resolution and config loading into `paperforge/config.py`. Both the CLI and worker scripts import from this module. The `paperforge_paths()` function returns a dict of resolved `Path` objects used consistently across the system.
**Consequences:**
- (+) Single source of truth for path construction.
- (+) CLI `paperforge paths --json` outputs exactly the paths workers use.
- (+) Tests can patch `paperforge_paths` to redirect output.
- (-) Requires careful import ordering to avoid circular dependencies.

---

### ADR-008: Three-Way Repair

**Status:** Accepted
**Phase:** 7 (Repair & Consistency)
**Context:** Over time, two sources of truth for a paper's status can diverge: the formal note frontmatter and the actual OCR output directory. Users may manually edit one without updating the other.
**Decision:** Implement `paperforge repair` with divergence detection:
1. Scan all formal notes
2. Compare `ocr_status` in formal note vs. `meta.json`
3. Report discrepancies in a structured table
4. With `--fix`, propagate the most reliable source (OCR directory > formal note)

Default mode is `--dry-run`: show discrepancies without modifying files.
**Consequences:**
- (+) Detects and fixes silent data drift.
- (+) Safe by default: dry-run lets users review before applying.
- (+) Verbose mode explains exactly which source was chosen and why.
- (-) Cannot detect semantic divergence (e.g., user intentionally wants different statuses).


---

### ADR-009: Rollback in Prepare

**Status:** Accepted
**Phase:** 8 (Agent Hardening)
**Context:** The `prepare_deep_reading()` function in `ld_deep.py` writes multiple files (figure-map.json, chart-type-map.json) and modifies the formal note before the Agent begins reading. If any step fails, partial writes leave the vault in an inconsistent state.
**Decision:** Implement rollback tracking in `prepare_deep_reading()`:
1. Before writing, snapshot the formal note content.
2. Track every file written or modified in a `written_files` list.
3. If any step raises an exception, delete all written files and restore the formal note.
4. Return an error dict with the exception message.

Tests in `test_prepare_rollback.py` verify this behavior by mocking failures at each step.
**Consequences:**
- (+) Failed preparations do not corrupt user data.
- (+) Idempotent retries: user can re-run `/pf-deep` after fixing the issue.
- (+) Explicit contract: `prepare_deep_reading()` returns `{"status": "ok"}` or `{"status": "error"}`.
- (-) Slightly more complex prepare logic; requires careful file tracking.

---

### ADR-010: Command Unification

**Status:** Accepted
**Phase:** 9 (Systematization)
**Context:** v1.1 had fragmented command namespaces: CLI used `selection-sync`/`index-refresh`, Agent used `/LD-deep`/`/LD-paper`, and legacy scripts used `/lp-*` prefixes. This confused users and complicated documentation.
**Decision:** Unify under a single namespace:
- **CLI:** `paperforge sync` (replaces `selection-sync` + `index-refresh`), `paperforge ocr` (replaces `ocr run`)
- **Agent:** `/pf-deep`, `/pf-paper`, `/pf-ocr`, `/pf-sync`, `/pf-status`
- **Code:** Shared implementations in `paperforge/commands/` package

Old commands remain as backward-compatible aliases in `cli.py` but are deprecated in documentation.
**Consequences:**
- (+) Single mental model: one command name maps to one concept.
- (+) Reduced documentation surface: one doc per command, not three.
- (+) Easier to add new platforms: agent commands reference the same registry.
- (-) Breaking change for v1.1 users: requires migration guide (see `docs/MIGRATION-v1.2.md`).

---

### ADR-011: Zotero Path Normalization Strategy

**Status:** Accepted
**Phase:** 11 (Path Normalization & Architecture Hardening)
**Context:** Better BibTeX (BBT) exports attachment paths in three different formats depending on export settings and platform: absolute Windows paths (`D:\Zotero\storage\KEY\file.pdf`), `storage:` prefixed paths (`storage:KEY/file.pdf`), and bare relative paths (`KEY/file.pdf`). PaperForge needs to normalize these to a single internal representation and generate valid Obsidian wikilinks that work across Windows and macOS/Linux. Additionally, users may keep their Zotero data directory outside the Obsidian vault, requiring junction/symlink resolution.

**Decision:** Implement a three-stage normalization pipeline with explicit decisions for each ambiguity:

1. **D-01 — Normalize all paths to `storage:KEY/filename.pdf`:** `_normalize_attachment_path()` handles all three BBT formats and converts them to a unified `storage:` representation with forward slashes. Absolute paths outside Zotero storage get an `absolute:` prefix for explicit handling.

2. **D-02 — Hybrid main PDF selection:** `_identify_main_pdf()` uses a three-priority strategy: (1) attachment with `title == "PDF"`, (2) largest file by size (or shortest title if sizes are equal/unavailable), (3) first PDF in the list. All other PDFs become `supplementary`.

3. **D-03 — Store raw BBT path for debugging:** Every attachment carries `bbt_path_raw` preserving the original export string, enabling diagnosis when normalization produces unexpected results.

4. **D-04 — Extract 8-character storage key:** `zotero_storage_key` is extracted from absolute paths (`.../storage/8CHARKEY/...`) or `storage:8CHARKEY/...` prefix. This key is used for OCR directory naming and cross-referencing.

5. **D-05 — Resolve junctions before computing relative paths:** `absolutize_vault_path()` gains a `resolve_junction=True` parameter. When enabled, Windows junctions/symlinks in the path are resolved to their targets before `relative_to(vault)` is computed, ensuring wikilinks point to the true file location.

6. **D-06 — Track path errors explicitly:** A `path_error` frontmatter field (`not_found`, `invalid`, `permission_denied`) is set when PDF resolution fails. `paperforge repair --fix-paths` can re-run normalization and clear the error if the issue is resolved.

7. **D-07 — Doctor detects Zotero location and recommends junction:** `paperforge doctor` checks whether Zotero is inside the vault, outside with a junction, or missing. When outside without junction, it prints the exact `mklink /J` command needed.

8. **D-08 — Wikilinks use forward slashes exclusively:** All generated `pdf_path` values use `[[relative/path/file.pdf]]` format with `/` separators, even on Windows. `Path.as_posix()` is used instead of string replacement for robustness.

**Consequences:**
- (+) All real-world BBT export formats are handled without user configuration changes.
- (+) Wikilinks are vault-relative and work on all platforms.
- (+) Junctions are transparently resolved; users don't need to know the real Zotero data dir path.
- (+) Path errors are visible, diagnosable, and auto-repairable.
- (-) `storage:` prefix semantics are overloaded: it means "relative to Zotero data dir" in `pdf_resolver.py`, but the actual Zotero structure has an intermediate `storage/` directory. This requires `zotero_dir` configuration to point to the correct level.
- (-) One extra frontmatter field (`path_error`) adds noise to formal notes; it is omitted when empty.

---

### ADR-012: Shared Utilities Extraction (`_utils.py`)

**Status:** Accepted
**Phase:** 14 (Shared Utilities Extraction)
**Context:** Approximately 1,610 lines of utility code were copy-pasted across 7 worker modules; changes to one copy often missed others; bug fixes had to be applied N times. Each worker module independently defined `read_json`, `write_json`, `yaml_quote`, `slugify_filename`, `lookup_impact_factor`, and other helpers — with identical logic but subtle behavioral drifts over time.

**Decision:** Create `paperforge/worker/_utils.py` as a pure leaf module organized by category (JSON I/O, YAML Helpers, String/Path Utils, Journal Database, Constants). The module must never import from `paperforge.worker.*` or `paperforge.commands.*` — only from stdlib and `paperforge.config`. Functions are imported by workers as `from paperforge.worker._utils import read_json, ...`. Re-exports with `# Re-exported from _utils.py for backward compatibility` comments preserve backward compatibility in original modules.

**Consequences:**
- (+) Single source of truth for utility functions — changes in one place propagate to all workers.
- (+) Easier testing — dedicated `_utils.py` unit tests (Phase 19).
- (+) No circular imports — leaf module constraint enforced by code review and consistency audit hook.
- (-) Re-export comments add minor clutter to original worker modules.
- (-) Module must be carefully audited at every change to maintain leaf status (import only stdlib + `paperforge.config`).

---

### ADR-013: Dual-Output Logging Strategy

**Status:** Accepted
**Phase:** 13 (Logging Foundation)
**Context:** The codebase used ad-hoc `print()` calls for all output — user-facing status, diagnostic traces, and error messages. This made it impossible to filter log levels, broke piped command output when diagnostic text appeared on stdout, and provided no structured error reporting for troubleshooting.

**Decision:** Implement a dual-output strategy:
1. `print()` preserved for user-facing formatted output on stdout only — existing piped commands and Agent scripts that parse stdout remain unmodified.
2. `logging.getLogger(__name__)` used for all diagnostic/trace/error output to stderr.
3. A `configure_logging(verbose: bool)` function in `paperforge/logging_config.py` configures the root logger.
4. Log level defaults to `INFO` (from `PAPERFORGE_LOG_LEVEL` env var) and switches to `DEBUG` when `--verbose`/`-v` is passed.

**Consequences:**
- (+) Structured log output with levels, module names, and timestamps — dramatically easier debugging.
- (+) Piped stdout remains clean — downstream consumers (Agent scripts, `grep`) see only user-facing output.
- (+) `--verbose` enables per-module debugging without modifying code.
- (-) Two output channels require documentation — users must know stdout (user-facing) vs stderr (diagnostic).
- (-) Existing `print()` calls for user-facing output remain as-is — behavioral change guarantee maintained.

---

### ADR-014: Native Obsidian Bases View, Daemon-Free State Reactivity & Living Paper Memory (v2.2)

**Status:** Accepted
**Context:** Relying purely on Markdown YAML frontmatter for both user queues (`do_ocr`, `analyze`) and mutable machine states caused redundant YAML rewrites, lacked real-time UI updates between external CLI runs and Obsidian, and exposed overly heavy manual forms in the sidebar and PDF popover. Additionally, Agents lacked an error-tolerant mechanism to anchor highlights onto real PDF pages across OCR hyphenation, symbol drift, and scanned pages.

**Decision:**
1. **Native Obsidian `BasesView` (`paperforge-table`) + YAML Read/Write Decoupling**: `paperforge/worker/base_views.py` configures `.base` files with `type: paperforge-table`, handled by `PaperForgeBasesView` (`plugin/src/views/paperforge-base-view.ts`). Machine state (`ocr_status`, `deep_reading_status`, cognitive counts) renders read-only from SQLite/index via `paperforge memory-card base-snapshot --json`, while user queue checkboxes route through `client.setNoteFlag()`. `asset_index.py:_build_entry` enforces a no-op write guard to skip redundant YAML rewrites.
2. **Daemon-Free Live UI Reactivity (`.state-seq.json`)**: `paperforge/services/state_signal.py` atomically increments `<indexes_dir>/.state-seq.json` on Python state mutations (`sync`, `ocr`, `memory-card`, `annotations`). `main.ts` watches `.state-seq.json` with a 150ms debounce and broadcasts `"paperforge:state-changed"` so open Base tables, PDF viewers, and Dashboard memory cards refresh live without a persistent background daemon.
3. **Evolving Living Paper Memory Cards**: `paper_memory_cards` + `paper_memory_history` (plus `<workspace>/ai/memory-card.json`) maintain 5 refined facets (`idea_logic`, `methods_params`, `research_craft`, `critique_limits`, `my_connection`) updated via `paperforge memory-card refine`.
4. **3-Stage Fuzzy PDF Sentence Grounding (`paperforge/services/pdf_grounding.py`)**: Stage 1 narrows candidate OCR blocks (`±1` page); Stage 2a/2b folds ligatures, hyphenation, and math symbols on PyMuPDF `rawdict` word streams (including same-page cross-column rescue for merged columns); Stage 3 honestly degrades scanned/unmatched blocks to left-margin vertical brackets (`kind="margin"`, `grounding_tier="margin_fallback"`). All AI marks carry `author="agent"` for independent toggling and adoption (`[✓ 采纳]`) in `PaperForgePdfView`.

---

## Extension Points

### Adding a New CLI Command

1. **Create command module** in `paperforge/commands/<command_name>.py`:
   ```python
   import argparse

   def run(args: argparse.Namespace) -> int:
       """Execute the new command."""
       # Your logic here
       return 0
   ```

2. **Register in `paperforge/commands/__init__.py`**:
   ```python
   _COMMAND_REGISTRY = {
       # ... existing commands ...
       "mycommand": "paperforge.commands.mycommand",
   }
   ```

3. **Add CLI parser entry** in `paperforge/cli.py` `build_parser()`:
   ```python
   sub.add_parser("mycommand", help="Description of my command")
   ```

4. **Add dispatch branch** in `paperforge/cli.py` `main()`:
   ```python
   if args.command == "mycommand":
       from paperforge.commands import mycommand
       return mycommand.run(args)
   ```

5. **Assign the new test file to a CI shard and check module boundaries**:
   ```bash
   python scripts/ci_shard.py --write
   python scripts/check_module_graph.py --check
   ```

### Adding an OCR Provider

1. Implement the `OCRProvider` protocol (`paperforge/providers/base.py`) so `submit_pdf`, `poll_job`, and `parse_result` return normalized canonical raw-block schemas.
2. Register the provider in `resolve_ocr_provider()` inside `paperforge/providers/__init__.py`.
3. Add offline contract tests under `tests/unit/` asserting zero impact on `paperforge/worker/ocr_blocks.py` or downstream V3 stages.

### Adding an Embedding Provider

1. Implement `EmbeddingProvider` (`paperforge/embedding/providers/base.py`).
2. Add its prerequisite check and instantiation branch to `check_embedding_provider_prereqs()` and `resolve_embedding_provider()` in `paperforge/embedding/providers/__init__.py`, and register the `vector_db_provider_type` choice in `paperforge/config.py`.
3. Verify `preflight.py`, `builder.py`, `dim_detect.py`, and `search.py` resolve through the factory uniformly without extra optional SDK imports at preflight time.

### Agent Skill Packaging & Platforms

Packaged Agent skill prompts and workflows live in `paperforge/skills/paperforge/` and are deployed into any supported harness directory via `paperforge skill deploy --to <dir>` (default `.agents/skills`). Supported platform IDs are enumerated in `paperforge/config.py:AGENT_PLATFORM_IDS`.

---

### OCR-v2 Structural Role Gate

OCR-v2 treats OCR labels and `assign_block_role()` output as observations, not semantic truth. `build_structured_blocks()` stores `seed_role`, `seed_confidence`, and `seed_evidence` while leaving final roles unassigned. `normalize_document_structure()` builds document-level anchors, zones, families, `abstract_span`, `reference_zone`, and figure/table reader evidence before assigning final high-risk roles.

Any final role in `VERIFY_REQUIRED` must have `role_verification_status: ACCEPT`, `role_source`, and `role_evidence`. If a high-risk seed is not accepted by a verifier, production downgrades it to a safe non-final role or candidate and reports the correction in `role_gate_summary`; it does not silently pass the seed through. After the gate runs, role mutators may only write candidate fields, move before the gate, or re-run the gate.

`render_fulltext_markdown()` consumes accepted artifacts: Abstract from `abstract_span`, References from `reference_zone`, figures from `reader_figures`, and tables from table reader/table inventory artifacts. It must not rebuild semantic sections by globally scanning bare role labels. OCR health includes `role_gate_summary`; corrected seeds are warning/info, while final unverified roles and seed passthrough degrade health.

---

### ADR-015: AsterLab Design System, Single-View `.base` Selection Header, & macOS Preview PDF Reader

**Context**: Prior UI iterations stacked emoji-heavy status badges, duplicated Obsidian's Base toolbar with a second button bar, generated separate `待 OCR` / `待深度阅读` Base views that pulled researcher focus toward low-frequency backend plumbing, and used an intrusive selection popover in the PDF reader.

**Decisions**:
1. **Unified Semantic Design Tokens (`ui_theme_mode`)**: Adopt the warm-neutral AsterLab MyGo palette (`#f7f6f3` light / `#171614` dark / single violet accent) and strict 4px grid / 3-tier radius geometry as default (`asterlab`), paired with a live CSS custom-property bridge (`obsidian`) that inherits Obsidian theme backgrounds and `--interactive-accent`. Zero UI emojis; all controls use `1.65px` stroke vector icons (`src/views/icons.ts`), tabular numerals, and scholarly copy with technical identifiers tucked into secondary disclosures.
2. **Streamlined Single-View `.base` & Multi-Select Header Bar**: `paperforge/worker/base_views.py` converges on one primary `文献库` view (`type: paperforge-table`) while retiring legacy PF-managed `控制面板` / `待 OCR` / `待深度阅读` views (preserving user custom views untouched). `PaperForgeBasesView` honors Obsidian's `config.getOrder()`, `config.getDisplayName()`, and `data.groupedData`, removes per-row action button walls and checkbox flag columns, and moves batch execution to a contextual selection header bar (`已选 N 篇` + `解析全文`) backed directly by `ActionScope { kind: "papers", keys }` — eliminating high-frequency YAML frontmatter churn.
3. **macOS Preview Two-Tier PDF Reader & Extended `style_json` Sidecar**: `PaperForgePdfView` adopts Apple Preview's quiet `40px` primary toolbar (including dual-mode split `高亮 | ▾` supporting selection-first zero-popup highlighting and continuous pen toggle) plus a collapsible `36px` `标记` (`Markup`) toolbar for `underline`, `strikethrough`, `ink`, `shape` (`rect` / `ellipse` / `arrow` / `line`), `textbox`, and `note`, alongside Zotero-style `拷贝引用至笔记` Markdown backlinks. Backend `paper_annotations` stores arbitrary vector/typography metadata in `style_json TEXT NOT NULL DEFAULT '{}'`.

---

### ADR-016: AsterLab UX Contract Alignment (Single-Authority Tokens, Unified Vocabulary, Recoverable Inline Errors, Activity Strip, & Responsive Gates)

**Context**: Comparing PaperForge's `v4` Obsidian UI against AsterLab's post-2026-11-12 UX Contract (`ux-contract.md`, `design-system.md`, `UX-02`, `UX-07`, `UI-INT-10`, `CLOSE-07`) exposed structural gaps beyond palette alignment: 37 toast-only `[!!]` notices without in-surface recovery paths, mixed mode/status terminology across Base/Companion/OCR Workspace/Settings (`GLOBAL`, `PAPER`, `OCR Needed`, `KEY_FAILED`), multiple primary-styled CTAs competing in narrow `300px` sidebars, fragmented background-task visibility, disconnected Living Memory text vs PDF page/figure anchors, and `styles.css` literal drift (`8px` radii, non-4px gaps) lacking narrow-pane and dark-mode screenshot regression gates.

**Decisions**:
1. **Single-Authority Token & Geometry Discipline**: Normalize new/remediated CSS rules in `paperforge/plugin/styles.css` onto `--pf-radius-control` (`6px`), `--pf-radius-panel` (`10px`), `--pf-radius-dialog` (`12px`), `4px` spacing multiples, and zero raw `[!!]`/`[OK]` log prefixes on user surfaces. Keep zero literal colors outside token definitions.
2. **Unified Domain & Mode Vocabulary**: Localize and align Companion mode badges (`工作区` / `单篇` / `集合` / `版本`), paper recommendation labels (`需要同步` / `需要解析` / `建议精读` / `已就绪`), OCR Workspace states (`已解析` / `排队中` / `解析中` / `部分解析` / `解析异常` / `未解析` / `无附件`), and secondary technical disclosure headings (`渲染核查` instead of raw `Render Quality`, localized `PDF 状态` / `解析状态` / `附件状态` / `笔记路径`) while preserving stable DOM `data-pf-testid` / `data-pf-mode` hooks for automation.
3. **Recoverable Inline Errors (`Cause + Next Action`)**: Replace toast-only `[!!]` error dead-ends in `PaperForgeStatusView` and `OcrWorkspaceView` with an inline persistent recovery banner (`_renderInlineRecoveryBanner`) carrying localized cause copy plus one-click recovery buttons (`重试` / `同步文献库` / `打开设置`), retaining transient `Notice` only for non-blocking confirmations or supplementary cues without `[!!]`/`[OK]` machine prefixes.
4. **Task-First Single Primary Budget & Zero-Idle Global Activity Strip**: Enforce at most one `.primary` CTA per viewport region in Companion Global and Paper modes (`打开文献库` primary in Global; `打开 PDF` or contextually recommended `解析全文` primary in Paper). Expose `getActiveBackgroundTasks()` from `PaperForgePlugin` to drive a shared `.pf-global-activity-strip` (0px height when idle; live progress + `查看/跳转` DeepLink when OCR / Sync / Embedding runs).
5. **Memory ↔ PDF DeepLink & Responsive Split-Pane Toolbar**: Parse inline page/figure anchors (`[p.N]`, `p.N`, `第 N 页`, `Sec./Fig.`) in Companion Living Paper Memory cards into clickable DeepLinks invoking `openPaperPdf(key, { page })`; make `PaperForgePdfView` toolbar overflow cleanly with compact split-pane breakpoints (`<= 680px`); extend `scripts/dev/render_obsidian_ui_docs.py` + `_obsidian_ui_showcase.ts` to test AsterLab Dark mode, narrow `320px` sidebar width, and narrow `640px` split PDF width alongside CSS token regression tests.

---

### ADR-017: Obsidian Native Radii Sync, Liquid Glass v2 (Light Frost / Dark Clear), & Four-Tier Micro-Motion System

**Context**: Following `docs.asterlab.party/docs/handbook/design-system.md` and `liquid-glass.md`, defaulting to fixed warm-paper hex values and static `6/10/12px` radii can look visibly foreign inside custom Obsidian themes (Minimal, Things, Cupertino, Border), while uniform `backdrop-filter` light blurs wash out dark Obsidian panes.

**Decisions**:
1. **Obsidian Host Bridge Default & Native Radii Inheritance**: Default `ui_theme_mode` to `"obsidian"` (live `--background-*`, `--text-*`, `--interactive-accent`), while upgrading `"asterlab"` to AsterLab's Pure Obsidian preset (`#ffffff` / `#111215`, `#6c5ce7` / `#a596ff`) and preserving `"warm"` (`#f7f6f3` / `#171614`) as an explicit preset. Bind `--pf-radius-control`, `--pf-radius-btn`, `--pf-radius-panel`, and `--pf-radius-dialog` directly to `--input-radius`, `--button-radius`, `--radius-s/m/l`, and `--modal-radius` with `6/10/12px` fallbacks.
2. **Liquid Glass Light vs Dark Smoked Clear (Anti-Glass-on-Glass)**: Restrict glass translucency (`blur(22px) saturate(185%)` + inner top specular highlight) to floating toolbars, multi-select bars, and popovers; use smoked dark clear masks (`rgba(20, 22, 28, 0.86/0.92)`) in dark mode; keep sidebars, base tables, and modals solid (with `ui_liquid_glass` toggle -> `body.pf-no-glass`).
3. **Four-Tier Physical Micro-Motions & Accessibility**: Implement `MotionMicro` (`100ms` tactile press `scale(0.97)`), `MotionSnappy` (`160ms` bar float-up & segmented lift), `MotionFluid` (`220ms` spring popover & disclosure animation), and `pf-nudge` (`±5px` shake on validation reject, e.g., empty Living Memory save), respecting both OS `prefers-reduced-motion` and plugin `reduce_motion` (`body.pf-reduce-motion`).

---

### ADR-018: Unified File & State Engine, SQLite Runtime SSOT, Identity-Anchored Workspaces, & Atom-Level Safe Migration

**Context**: Auditing multi-era veteran vaults (e.g., mixed `v1.5.15` / `v2.0.0-rc.*` / `System/PaperForge` + `.paperforge/trash` states) and current migration/index paths exposed structural fragility: (1) splitting runtime record authority across monolithic `formal-library.json` (O(N) full-file rewrite, single-byte blast radius, drift vs `paperforge.db`), `paper-meta.json` cached path strings, and scattered JSON queues/caches (`ocr-queue.json`, `ocr_maintenance.json`, `vector-build-state.json`, `.sync-fastpath.json`); (2) relying on brittle filename prefixes (`"KEY - Title"`), folder depth (`len(parts) == 2`), `slugify` path reconstruction, and `glob(f"{key} - *")` rather than structured identity anchors; (3) whole-vault migration rollbacks and `materialization/ocr.py` judging missing `blocks.raw.jsonl` as requiring paid remote OCR even when canonical `json/result.json` is intact; and (4) remaining unguarded `unlink()` calls in sync/index cleanup and blind `System/Zotero` moves. Detailed design is recorded in [`docs/adr/0006-unified-engine-ssot-and-safe-migration.md`](adr/0006-unified-engine-ssot-and-safe-migration.md).

**Decisions**:
1. **Ownership-Split SSOT (Zero Competing Runtime Truths)**:
   - **Zotero** remains the upstream bibliographic truth (read-only import).
   - **Per-Paper Text/JSONL Sidecars** hold human-sovereign knowledge and crash-resilient recovery sources (`<KEY>.md` with YAML `zotero_key`, append-only `<ws>/annotations.jsonl`, `<ws>/ai/memory-card.json`, `reading-log.jsonl`, `project-log.jsonl`, and write-once OCR truth `.paperforge/ocr/<KEY>/json/result.json`), keeping fault radius strictly bounded to 1 paper and enabling Calibre-style lossless SQLite reconstruction if the DB is ever lost.
   - **SQLite (`paperforge.db`) as Unified Engine SSOT**: Consolidate global paper records, workspace path registries, task/OCR/build queues, OCR summary projections, and event sequence logs into ACID transactions inside `paperforge.db`, demoting/phasing out monolithic `formal-library.json` and scattered runtime JSON state files.
2. **Identity-First Resolution (Ban String/Positional Guessing)**: Replace filename prefix splitting, hardcoded directory depth checks, title-slug path guessing, and wildcard `glob("{key} - *")` with a `zotero_key`-anchored `workspace_registry` backed by `paper-meta.json` / note frontmatter / SQLite.
3. **Atom-Level OCR Truth Salvage & Per-Item Safe Migration**:
   - Elevate `json/result.json` as Tier-0 salvageable OCR truth so missing/corrupt derived files (`blocks.raw.jsonl`, `blocks.structured.jsonl`, `fulltext.md`, `assets/`) trigger zero-cost local `backfill_from_result` instead of paid re-OCR.
   - Execute migrations via capability/shape fingerprinting (`VaultUpgradeInspector`), pre-flight backups of small configs/DBs/Bases, per-paper isolated transactions (never letting 1 defective paper abort 971 others), and strict quarantine (`quarantine_move` to `.paperforge/trash/` or `.paperforge/backups/`) in place of bare `unlink()` / `rmtree()`. Direct deletion is permitted only on verified PaperForge-owned artifacts after explicit user confirmation.
4. **Standard Convergence & Stateful Daemon Engine**: Standardize new vaults on `system_dir: ".paperforge"`, `.agents/skills`, and explicit `.paperforge/vault-manifest.json` layout versioning; evolve `paperforge daemon` from a stateless CLI wrapper into an in-process engine host with warm SQLite read models, dirty-set workspace tracking (eliminating repeated full-vault `rglob("*.md")` scans), and background resumable task scheduling.

---

### ADR-019: Hybrid Native Rust Sidecar (`paperforge-daemon`) + On-Demand Python Compute Workers

**Status:** Superseded by ADR-024 (originally Accepted in v2.0)
**Context:** Full-scale rewriting of PaperForge's 42.7k-line V3 OCR geometric/layout rules in Rust offers negligible speedup (remote OCR/Embedding APIs and C-backed `PyMuPDF`/`sqlite-vec` dominate heavy compute) at extreme regression risk across the 555-paper corpus. Conversely, keeping Obsidian's instant-boot UI, SQLite FTS5 metadata search, Base table snapshots, configuration reads/writes, and background process supervision behind a Python interpreter incurs ~300–500ms cold-start latency and requires Python installation before a new user can even browse or search an existing vault.

**Decision:** Adopt the `uv` / `ruff` hybrid architecture via `crates/paperforge-daemon` + `paperforge/plugin/src/services/native-daemon.ts`:
1. **Zero Local Rust Requirement**: GitHub Actions (`publish.yml`) cross-compiles standalone single-file native binaries (`~2–3 MB`, statically bundling SQLite + FTS5 + native TLS) for all 6 desktop targets (`win32` `x64`/`arm64`, `darwin` `arm64`/`x64` with `codesign --force --sign -`, and `linux` `x64`/`arm64` static `musl` with zero `glibc` version coupling). The plugin verifies SHA-256 against `checksums.txt` and installs into `~/.paperforge/bin/` via Node `https` (avoiding browser `com.apple.quarantine` attributes on macOS).
2. **Instant `< 2ms` Native Control & Query Fast-Path (Zero-Python Ready)**: `crates/paperforge-daemon` speaks the exact `paperforge daemon --stdio` JSON-RPC + duplex NDJSON push wire protocol at `~4–6 MB` RSS, natively executing `config list|get|set|unset|validate|paths|init`, `paths`, `memory-card base-snapshot`, `search` (SQLite FTS5 BM25), zero-Python `upgrade --plan` provenance checks, and all `ControlDaemon` supervision/notice/health ops.
3. **Zero-Script Native Python Provisioning (`install-runtime` / `runtime.*`)**: When a fresh user enables Python compute features (`OCR`, `Zotero Sync`, `Vector`, `Upgrade --apply`), `paperforge-daemon` downloads pinned `uv` (`0.13.9`, SHA-256 verified), extracts it in pure Rust (`zip`/`flate2`/`tar`), provisions Python 3.12 + `paperforge[vector]` wheels with domestic mirror fallbacks, writes `installer.log`, and streams duplex `task.updated` phases — eliminating brittle temporary `.ps1`/`.cmd`/`.sh` installer scripts while keeping heavy CPython/PyMuPDF wheels out of the tiny Rust binary.
4. **On-Demand Ephemeral Python Workers**: Heavy or domain-complex commands (`ocr`, `sync`, `embed`, `upgrade --apply`, `probe`, `auth`, `annotations`) transparently delegate to the published Python runtime (`pointer.json` / `PAPERFORGE_PYTHON_EXE`), keeping the 42.7k-line V3 OCR engine 100% authoritative while reclaiming 100% of worker RAM upon job completion.

---

### ADR-020: Unified SQLite Literature Organizer SSOT (`paperforge.db`) & Selective Read-Only Frontmatter Projection

**Status:** Accepted (v2.1)
**Context:** Researchers need nested project/topic folders (`我的课题`, e.g., `Review/Included`) independent of Zotero's read-only collections without introducing a second competing SQLite database, triggering frontmatter write races during `sync`, or invalidating vector embeddings on every folder move.

**Decision:**
1. **Single Database Authority (`paperforge.db`)**: Store `org_folders` and `org_memberships` (indexed via `idx_org_folders_parent` and `idx_org_memberships_paper`) directly inside unified `paperforge.db` (keeping `CURRENT_SCHEMA_VERSION = 7`). Folder and membership mutations execute in `<0.5ms` ACID transactions (`crates/paperforge-daemon/src/org_ops.rs`) and **never** touch `vec_*`, `body_units`, `object_units`, `build_state`, `paper_state_hash`, or `canonical_index_hash` — guaranteeing **zero vector-rebuild invalidation** when reorganizing papers.
2. **Shadow-Swap Preservation & Disaster-Recovery Mirror**: Register `org_folders` and `org_memberships` in `_TIER0_PRESERVED_TABLES` (`paperforge/memory/schema.py`) and mirror every mutation atomically to `.paperforge/config/org-snapshot.json`. Both Rust (`org_ops.rs`, `index_ops.rs`) and Python (`paperforge/memory/org_store.py`, wired into `builder.py`, `refresh.py`, and `services/embedding.py`) auto-restore from `org-snapshot.json` whenever `org_folders` is empty, surviving `memory build` and `embed build` shadow-DB swaps losslessly.
3. **Single Atomic Read-Only Frontmatter Projection (`projects: [...]`)**: The Rust daemon is the single atomic writer projecting hierarchical folder paths into YAML `projects: [...]` on **only affected `.md` notes** (preserving 100% of user YAML, line endings, and body; untouched notes are never rewritten). Zotero's `collection_tags` stays a strictly read-only upstream mirror so organizer moves and Zotero sync never overwrite each other. Python `sync` reads `org_memberships` (and preserves existing `projects:` verbatim when empty).
4. **Native SQL Filtering Across Query & MCP Surfaces**: Exposed via RPCs (`org.tree`, `org.folder.create`, `org.folder.rename`, `org.folder.delete`, `org.assign`), `memory-card base-snapshot` (`projects`, `org_folder_ids`), and native `org_memberships JOIN org_folders` filtering (`--org-folder` / `org_folder`) across `search`, `retrieve`, `try_retrieve_bm25_native`, and MCP tools (`paperforge_search`, `paperforge_retrieve`, `paperforge_library_query`). Deleting a folder cascades subfolders/memberships only and **never** deletes papers or notes.

---

### ADR-021: Python ↔ Rust Sync Parity Contract & Day-1 Local ONNX Metadata Embedding

**Status:** Accepted (v2.1)
**Context:** Divergent note-naming conventions between Python CLI `sync` and Rust daemon `sync` caused duplicate notes (`<KEY>.md` vs `<KEY> - <Title>.md`), broken external `[[...]]` PDF wikilinks, empty `papers`/`paper_fts` immediately after `sync`, and zero semantic search or `related` recommendations until paid cloud OCR completed.

**Decision:**
1. **Canonical Note & Frontmatter Contract (Python + Rust 1:1 Parity)**:
   - Canonical formal note path: `<lit_dir>/<domain>/<KEY> - <slug>/<KEY>.md` (with legacy `<KEY> - *.md -> <KEY>.md` self-healing and duplicate detection in `asset_index.py`, `repair.py`, `prune.py`, and `sync_ops.rs`).
   - Preserve full hierarchical `collection_path` (e.g. `Domain/Subtopic/Leaf`) and top-level ancestor `domain`.
   - External OS `pdf_path` values outside the vault are **never** wrapped in `[[...]]` (only in-vault/junction files use `[[rel/path]]`), and `paper_assets.exists_on_disk` strips `[[...]]` defensively.
   - Emit numeric YAML `impact_factor` (`float`/`null`), quoted/sanitized all-numeric tags (`"col-1"`), `journal_partition` & `impact_factor_source` in frontmatter + SQLite `papers`, and omit duplicate full `abstract:` from YAML frontmatter (kept in body `## 摘要` + SQLite `papers.abstract` to avoid ~64% Obsidian `metadataCache` bloat).
   - `paperforge config init` stamps modern v2 `system_dir: ".paperforge"` + `.paperforge/vault-manifest.json`; `config validate` fails closed with `rc=1` on missing/corrupt JSON; corrupt `paperforge.db` self-heals via quarantine+rebuild instead of crashing `sync`/`reconcile`.
2. **Immediate SQLite/FTS Projection & Day-1 Local ONNX Metadata Embedding**:
   - Both Python and Rust `sync` project `papers` + `paper_fts` immediately (eliminating the sync-then-search black hole) and stamp fresh `canonical_index_hash` / `last_full_build_at`.
   - At the end of `SyncService.run()`, when `vector_db_provider_type == "onnx_local"` and the local `potion-multilingual-128M` ONNX model is installed on disk, PaperForge runs a fail-soft single-batch local embedding of `Title + Authors + Journal + Abstract` (`unit_id="<KEY>:meta_abstract"`, `source_kind="metadata_abstract"`) into `vec_body` / `vec_body_meta` (skipped cleanly on cloud-paid providers or missing local model; never fails `sync`).
   - Once OCR completes for a paper, incremental `embed build` (`resume=True` by default; full rebuild via `--force` / `embed rebuild`) automatically replaces `<KEY>:meta_abstract` rowids with real `body_units` + `object_units` vectors.
   - `paperforge related` blends IDF-weighted Title+Abstract TF-IDF (2.5× title / 1.0× abstract, EN+CJK) with ONNX vector similarity so freshly synced un-OCR'd libraries deliver accurate recommendations on Day 1.
   - `reading_log` CLI writes mirror atomically into SQLite `reading_log`; `search_papers` queries `paper_memory_cards`, `paper_annotations`, and `reading_log` alongside `paper_fts`; Rust `query_ops.rs` supports hyphenated biomedical FTS5 tokens (`PD-1`, `IL-6`), native `Author Year` fast-paths, and CJK recall.

---

### ADR-022: Unified API Provider Management, Honest Probing & EasyScholar 4-Layer Anti-IP-Ban Architecture

**Status:** Accepted (v2.1)
**Context:** EasyScholar lookups were failing 100% on the defunct `.cn` domain, lacked credential-status parity across Python/Rust, risked IP bans during large library syncs, and several health probes reported misleading green/ready statuses on unconfigured WebVPN, HTTP 401 auth errors, or missing Ollama models.

**Decision:**
1. **Unified Credential & Endpoint Governance**: Manage `easyscholar` alongside `ocr` and `embedding` as a first-class OS-keyring `CredentialKind` (`auth status/set/delete` in both Python and Rust daemon), targeting live `https://www.easyscholar.cc` (overridable via `PAPERFORGE_EASYSCHOLAR_BASE_URL`, never `.cn`). Fresh EasyScholar cache/API results take precedence over stale Zotero `extra` fields when `journal_metrics_mode == "easyscholar"`, with multi-ISSN parsing and ISSN → JCR canonical title fallback (e.g. `2075-1729 -> Life-Basel`).
2. **4-Layer EasyScholar Anti-IP-Ban Architecture (`paperforge/journal_metrics.py`, `paperforge/worker/asset_index.py`)**:
   - **Layer 1 — Dual-TTL SQLite + In-Memory Dedup Cache**: Valid hits cache for **90 days**; genuine unmatched journals (`code == 200`, empty rank) persist `impact_factor_source='easyscholar_miss'` for **7 days** (never leaked to callers, never written on transient errors/caps/429s). Both in-memory hit and miss maps index normalized journal names alongside ISSNs so duplicate papers from the same journal trigger at most 1 HTTP call.
   - **Layer 2 — Politeness Pacing**: Thread-safe minimum interval between live HTTP requests (`PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S`, default `0.35s`).
   - **Layer 3 — Per-Sync Lookup Cap & Incremental Backfill**: Bounded budget per sync batch (`PAPERFORGE_EASYSCHOLAR_MAX_PER_SYNC`, default `25` unique uncached journals/sync via `easyscholar_sync_batch()`); cached hits/misses consume `0` budget and deferred journals backfill cleanly on subsequent syncs.
   - **Layer 4 — Circuit Breaker + Cooldown**: HTTP `429`/`403` (or API code `429`/`403`) or `3` consecutive errors (`PAPERFORGE_EASYSCHOLAR_MAX_CONSECUTIVE_ERRORS`) trip the breaker with a persistent 15-minute cooldown (`PAPERFORGE_EASYSCHOLAR_COOLDOWN_S=900`).
3. **Honest Reachability Probing (Zero Fake-Green States)**:
   - `native.provider.test` rejects empty Cloud API keys locally (`0` HTTP calls), fails closed on non-JSON WAF/HTML EasyScholar responses, and reports `reachable: false, model_found: false` when a requested Ollama model is absent.
   - `paperforge probe ocr` passes loaded vault config into `ocr_doctor()` and demotes readiness on HTTP 401/403; auth failures keep `ocr_status="pending"` (`pdf_only`) rather than mislabeling papers as `needs_repair`.
   - `native.fetch.diagnostics` distinguishes unconfigured institution access (`webvpn_state: "unconfigured"` → calm `network_mode: "direct"` / `"oa_only"`, `webvpn_expired: false`) from genuinely expired WebVPN sessions (`network_mode: "webvpn_expired"`, `webvpn_expired: true`) and respects `HTTP_PROXY`/`HTTPS_PROXY`.

---

### ADR-023: PDF 2-Tier Tile Rendering Engine, Exact-BBox Oklab Dark Mode & Companion Binary Hygiene

**Status:** Accepted (v2.1)
**Context:** High-zoom PDF rendering (`>= 200%–400%`) suffered canvas clamping/black-half artifacts, coarse dark-mode image heuristics sliced histology/fluorescence panels, un-bundled translation risked Windows stdin deadlocks, and failed companion downloads leaked `.zip.tmp` files on Windows (`EBUSY`).

**Decision:**
1. **2-Tier PDF.js Tile Engine (`paperforge/plugin/src/views/pdf-annotator.ts`, `pdf-live-translation.ts`)**:
   - Render via official PDF.js native `transform` matrices with explicit identity opaque white pre-fill (`blackRatio = 0` at 400% zoom).
   - Pair Tier-1 base canvas with multi-page `260px` overscan Tier-2 Hi-Res viewport tiles (`.pf-pdf-hi-tile` at `z-index: 3`, activating at `>= 1.85x` across both original and translated overlays) backed by bounded LRU `ImageBitmap` + `OffscreenCanvas` caches.
   - Side-by-side (`side_by_side`) mode cancels stale overlay renders on the left pane, clamps extension pages cleanly, and keeps toolbar page indicators synchronized.
2. **Exact-BBox Dark Mode Image Protection (`paperforge/plugin/src/views/pdf-dark-mode.ts`)**:
   - Replace coarse grid heuristics with exact PDF.js CTM-tracked raster image bounding boxes (`OPS.paintImageXObject` via `page.getOperatorList()` in `extractImageXObjectBBoxes`) merged with pixel-exact OCR `preserveRects` before applying the Oklab perceptual LUT.
   - Histology (H&E, Safranin-O, COL-II), darkfield fluorescence, SEM, and MRI/CT panels remain pixel-exact true-color while light-gray vector Abstract boxes invert cleanly to dark neutral ink.
3. **Companion Binary Pinning & Windows Temp Hygiene (`companion-bins.ts`, `supervisor.rs`)**:
   - Pin verified companion releases (`paperforge-trans v0.4.3`, `paperforge-fetch v0.1.5`, `paperforge-ocr-rs v0.2.1`, `paperforge-embed v0.2.0`) with SHA-256 verification.
   - Wait for Node `WriteStream` `'close'` before unlinking failed downloads on Windows (eliminating `EBUSY` `.zip.tmp` leaks) and sweep stale `>1h` `.*.tmp` files at startup (`sweepStaleCompanionTempFiles`).
   - Persist translation-generated OCR bundles atomically (`persist_generated_trans_ocr_bundle`) before dropping temp workdirs, and report `status="stale", ocr_bundle_missing=true` if a bundle is ever absent.

---

### ADR-024: Full Zero-Python Rust Core Cutover & Legacy Python Retirement

**Status:** Accepted (v2.1.11) · **Supersedes:** ADR-019
**Context:** ADR-019 originally kept a hybrid `paperforge-daemon` + on-demand Python worker model because rewriting the 42.7K-line Python V3 OCR rules carried high regression risk. Since then, the standalone Rust OCR engine (`LLLin000/PaperForge-ocr`, `paperforge-ocr-rs v0.2.1`) passed the full R0–R4 shadow parity gate (`1.7x–2.75x` faster than Python V3 OCR, `20/20` byte-deterministic), while `paperforge-embed v0.2.0` (`potion-multilingual-128M` ONNX sidecar), `paperforge-trans v0.4.3`, and `paperforge-fetch v0.1.5` matured into standalone native Rust binaries. Maintaining a second Python core, `uv`/virtualenv runtime installer, Python-to-Rust parity bridges, and a 4-shard Python pytest suite imposed high maintenance burden, inflated Obsidian plugin bundle size, and forced end users to install and repair managed Python environments.

**Decision:** Complete the cutover to a **100% Zero-Python Rust Core** and retire the legacy Python runtime and package from `LLLin000/PaperForge`:
1. **Rust OCR Engine Promotion (`paperforge-ocr-rs v0.2.1`)**: Promote `LLLin000/PaperForge-ocr` (`paperforge-ocr-rs v0.2.1`) — verified across the R0–R4 shadow parity gate (`1.7x–2.75x` speedup, `20/20` byte-deterministic) — as the sole OCR engine, replacing the legacy 42.7K-line Python V3 OCR in the main repository.
2. **Native Rust Port of Sync Metrics, Day-1 Embedding & Related Scoring**: Port EasyScholar `.cc` 4-layer anti-ban (`90d` hit / `7d` miss SQLite cache + normalized-name/ISSN dedup, `0.35s` pacing, `25`-journal per-sync cap with incremental backfill, `429`/`403`/3-error `15m` circuit breaker), Day-1 `:meta_abstract` local ONNX embedding (`potion-multilingual-128M` via `paperforge-embed`), and Title+Abstract TF-IDF `related` scoring directly into `crates/paperforge-daemon`.
3. **Retire Redundant `index` / `index.run` in Favor of Native Rust `ocr` + `ocr --dry-run`**: Rust `paperforge-daemon`'s native `ocr` pipeline already executes `OCR -> build_memory_db -> maybe_trigger_auto_embed` end-to-end. Retire the redundant `index` / `index.run` command and retarget Obsidian Base's `建立索引` confirmation flow to `ocr --dry-run --json` followed by native Rust `ocr`, preserving the exact user-facing label, plan DTO, modal confirmation, and activity strip.
4. **Retire Legacy Python Package, Runtime Installer & Python Test Suite**:
   - Retire the legacy `paperforge/` Python package, `runtime_ops.rs` `uv`/Python installer, `local_query_worker`, plugin Python-installer/bridge modules (`runtime-installer-launcher.ts`, `managed-runtime.ts`, `resolvePython` / `discoverUv`), and the legacy Python pytest suite & wheel/PyPI release pipeline.
   - Switch canonical version SSOT from `paperforge/__init__.py` to `paperforge/plugin/manifest.json` (`scripts/check_version_sync.py`, `scripts/bump.py`, `.github/workflows/publish.yml`), cross-checked against root `manifest.json`, `versions.json`, `paperforge/plugin/versions.json`, `crates/paperforge-daemon/Cargo.toml`, `paperforge/plugin/package.json`, root `package.json`, and `paperforge/plugin/main.js`.
   - Decouple standalone agent skill helpers (`paperforge/skills/paperforge/scripts/pf_deep.py`) to pure Python stdlib (`python3 -I`, zero `import paperforge`) and package `paperforge/skills/` as a deterministic release tarball alongside the 6-target `paperforge-daemon` binaries and Obsidian plugin assets.

**Consequences:**
- (+) End users install only the Obsidian plugin + SHA-256-verified native Rust binaries (`paperforge-daemon` + companions); zero Python, `uv`, `pip`, or virtualenv failures.
- (+) Smaller Obsidian plugin bundle (`main.js` well below `1,500 KB`) and faster, single-stack CI (L0 static gates + Rust `paperforge-daemon` & `paperforge-reconstruct` + Obsidian plugin build/Vitest/bench/lint + real-Chromium UI chaos).
- (+) Single source of truth for sync, organizer (`paperforge.db`), EasyScholar `.cc`, Day-1 `:meta_abstract` embedding, TF-IDF `related`, and OCR orchestration — eliminating Python ↔ Rust drift permanently.
- (-) Contributors modifying OCR layout rules work directly in `LLLin000/PaperForge-ocr` rather than the main repository.

---

## Multi-Repo Ecosystem & Release Policy

### Companion Repository Map

| Repository | Role | Pinned Version / Tag | Notes |
| :--- | :--- | :--- | :--- |
| **`LLLin000/PaperForge`** | Monorepo host (Zero-Python — ADR-024): Rust Daemon (`crates/paperforge-daemon`), Reconstruct SDK (`crates/paperforge-reconstruct`), Obsidian Plugin (`paperforge/plugin/`), Standalone Agent Skills (`paperforge/skills/`) | Base `v2.1.10` (`0822f847`) | Next patch cut: `v2.1.11` |
| **`LLLin000/PaperForge-trans`** | Bilingual academic PDF translator (`paperforge-trans` binary + fonts + bundled OCR invocation) | **`v0.4.3`** (`f143dca`, released) | Fixes bundled OCR `--cancel-stdin` deadlock, 2-col layout/placeholder isolation, Ollama `think: false`, inline LaTeX sub/sup |
| **`LLLin000/paperforge-fetch`** | OA / TDM / Institutional WebVPN PDF & JATS fulltext fetcher (`paperforge-fetch` binary) | **`v0.1.5`** (`e8fa05d`, released) | Fixes API-key redaction, publisher DOI-prefix TDM gating, terminal batch states, honest WebVPN diagnostics, EuropePMC JATS refs, zero CWD `./out/` side effects |
| **`LLLin000/PaperForge-ocr`** | Standalone Rust OCR engine (`paperforge-ocr-rs`) | **`v0.2.1`** | R0–R4 parity-verified (`1.7x–2.75x` faster, `20/20` byte-deterministic); replaces legacy 42.7K-line Python V3 OCR |
| **`LLLin000/PaperForge-embed`** | Standalone local ONNX embedding sidecar (`paperforge-embed`, `potion-multilingual-128M`) | **`v0.2.0`** | Zero-Python cross-lingual CN↔EN vector inference (Day-1 `:meta_abstract` + post-OCR fulltext) |
| **`LLLin000/PaperForge-sdk`** | Shared Rust schemas & SDK crates (`paperforge-sdk`) | `v0.3.1` | Keep as sibling directory of `PaperForge-trans` for local Cargo `path = "../PaperForge-sdk/..."` builds |
| **`LLLin000/paperforge-dsh`** | Auxiliary dataset/helper tooling | Archived / on-demand | Independent utility repo |

### Patch-Only Default Release Policy

- **Patch bump only by default (`X.Y.Z` → `X.Y.(Z+1)`)**: Every release across `PaperForge` and all companion repositories increments **only** the patch version (`Z + 1`) unless the maintainer explicitly instructs a minor (`Y + 1`) or major (`X + 1`) bump.
- **No machine-identifying paths or secrets in tracked files**: Enforced in CI by `python3 -I scripts/check_machine_paths.py` and `python3 -I scripts/check_no_evidence_tracking.py`. Always use generic placeholders (`<vault>`, `<workspace>/PaperForge`, `~/.paperforge/`).

---

## Glossary

- **Canonical Fact** — a fact whose single authority is a canonical storage location (paperforge.json, formal-library.json, OCR meta/artifacts, paperforge.db, build_state). Never re-derived or duplicated as a competing truth.
- **Semantic Read Model** — a Python-produced, versioned interpretation of canonical facts (`probe(module)`, `probe all`, typed detail commands). The only surface clients may consume for meaning; provenance/freshness-stamped projections, never competing facts.
- **Action Contract** — the declarative Python ActionSpec registry + generic runner: stable `action_id` names an executable operation, producers emit intent only, policy lives in one registry, confirmation is exact per-action, follow-up execution is explicit, and no command string or argv appears on any wire.
- **Bootstrap Adapter** — now read-only in Obsidian: it reads the Python-published runtime pointer and launches Core commands. A separate `paperforge runtime` CLI owns candidate environment creation, package lifecycle, verification, and pointer publication; Vault setup remains per-Vault configuration.
- **Client Cache** — the plugin's display-only last-known CLI responses in `data.json` (per module, `received_at`-stamped), rendered only for stale/error display; actions stay disabled until a fresh response newer than the last mutation arrives. Detail sets are in-memory only.
- **Convergence Tick** — one invocation of `paperforge sync` (external source detection + library sync + `reconcile(all)`), fired by a dumb client timer or headless scheduler. All triggers converge on the same Python semantics.

## Cross-References

- User-facing guide: [`AGENTS.md`](../AGENTS.md)
- Cloud-dev handoff & decision log: [`docs/HANDOFF.md`](HANDOFF.md)
- Installation instructions: [`docs/getting-started.md`](getting-started.md)
- Command reference: [`docs/COMMANDS.md`](COMMANDS.md)
- Migration guide: [`docs/MIGRATION-v1.2.md`](MIGRATION-v1.2.md)
- UI & Base visual design specification: [`docs/OBSIDIAN-UI-AND-BASE-DESIGN.md`](OBSIDIAN-UI-AND-BASE-DESIGN.md)
- Desktop installation & fast-update blueprint: [`docs/INSTALL-AND-UPDATE-ARCHITECTURE.md`](INSTALL-AND-UPDATE-ARCHITECTURE.md)
- Product requirements: `docs/prd-*.md`

---

*PaperForge | Architecture Documentation | For Maintainers and Contributors*
