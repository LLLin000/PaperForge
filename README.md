<div align="center">

<img src="docs/images/paperforge-banner.png" alt="PaperForge banner" width="100%" />

<h1>PaperForge</h1>

<p><strong>铸知识为器，启洞见之明。</strong> · <em>Forge Knowledge, Empower Insight.</em></p>

<p>
  <a href="https://github.com/LLLin000/PaperForge/releases"><img src="https://img.shields.io/github/v/release/LLLin000/PaperForge?style=for-the-badge&label=PaperForge" alt="PaperForge Release" /></a>
  <a href="https://github.com/LLLin000/PaperForge-ocr"><img src="https://img.shields.io/badge/OCR_Engine-PaperForge--ocr_v0.1.5_(Apache--2.0)-0EA5E9?style=for-the-badge" alt="PaperForge-ocr" /></a>
  <a href="https://python.org"><img src="https://img.shields.io/badge/Python-%3E%3D3.11-3775A9?style=for-the-badge&logo=python&logoColor=white" alt="Python" /></a>
  <a href="https://obsidian.md"><img src="https://img.shields.io/badge/Obsidian-%3E%3D1.11.4-7C3AED?style=for-the-badge&logo=obsidian&logoColor=white" alt="Obsidian Plugin" /></a>
  <a href="https://github.com/LLLin000/PaperForge/releases"><img src="https://img.shields.io/badge/Rust_Daemon-6_Platforms-EA580C?style=for-the-badge&logo=rust&logoColor=white" alt="Rust Daemon" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-CC--BY--NC--SA--4.0-lightgreen?style=for-the-badge" alt="License" /></a>
</p>

<p>
  <a href="README.zh.md">简体中文</a> · <strong>English</strong>
</p>

<p>
  <a href="#overview-free-local-core-vs-optional-byok">Overview</a> ·
  <a href="#why-paperforge">Why PaperForge</a> ·
  <a href="#companion-ecosystem-paperforge--paperforge-ocr">PaperForge-ocr</a> ·
  <a href="#feature-showcase">Showcase</a> ·
  <a href="#system-architecture--vault-layout">Architecture</a> ·
  <a href="#system-requirements--installation">Quick Start</a> ·
  <a href="#ai-agent-integration-16-native-mcp-tools--skills">MCP &amp; Agents</a> ·
  <a href="#security-privacy--reliability">Security</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="#documentation">Docs</a>
</p>

<p>
  <strong>PaperForge turns Obsidian + Zotero into a unified, evidence-grounded literature reading and research-memory workbench.</strong><br />
  Keep every paper, figure, dual-layer PDF highlight, semantic vector, and structured takeaway in one fast, local-first Obsidian vault — backed by a 6-platform Rust daemon and the decoupled <a href="https://github.com/LLLin000/PaperForge-ocr">PaperForge-ocr</a> engine.
</p>

</div>

---

## Overview: Free Local Core vs. Optional BYOK

PaperForge is **local-first and free out of the box**. You can sync Zotero, read and annotate PDFs, run hybrid semantic search, and connect AI agents via MCP without paying for any cloud API. Cloud services are strictly **optional Bring-Your-Own-Key (BYOK)** stored encrypted in your OS Keyring.

| Tier | What Works | Requirements |
| :--- | :--- | :--- |
| **100% Free & Offline Core** | • Read-only `zotero.sqlite` snapshot sync (no Better BibTeX)<br />• Native Obsidian `.base` workbench (Domain, Collection, Status, Annotations)<br />• Desktop-grade PDF reader (`multiply` highlights, TOC & figure coordinate jump, dual-layer human/AI marks)<br />• **Tier-1 offline PDF text extraction** (`native_pdf` via `pypdfium2` for born-digital PDFs, zero cloud upload)<br />• Built-in local semantic search (`minishlab/potion-multilingual-128M` ONNX + local reranker + SQLite FTS5 + `sqlite-vec`)<br />• Local Ollama embeddings (`http://127.0.0.1:11434/v1`)<br />• **16 native MCP tools** (including shell-free `paperforge_deep_read`) + Agent Skills (`/pf-deep`, `/pf-paper`)<br />• Open-source journal IF estimates (`≈`) & safe `.paperforge/trash/` governance | Obsidian Desktop `>= 1.11.4` + Zotero `6 / 7 / 8` |
| **Optional BYOK Enhancements** | • **Cloud Layout OCR**: PaddleOCR API feeds `PaperForge-ocr` for scanned PDFs, complex equations, hierarchical heading trees & cropped figure/table catalogs (Tier-0 cached locally for free re-parsing)<br />• **Cloud Embeddings**: SiliconFlow, Alibaba DashScope, Zhipu AI, OpenAI, or any OpenAI-compatible gateway<br />• **Exact JCR Metrics**: EasyScholar key upgrades open-source estimates (`≈`) to exact JCR Impact Factors & quartiles | API token stored in OS Keyring (never plaintext config) |

---

## Why PaperForge?

| Researcher Pain Point | Traditional Workflow | With PaperForge |
| :--- | :--- | :--- |
| **Library discovery & Zotero sync** | Fragile Better BibTeX scripts, Zotero DB locks, hunting across folders for high-IF papers | Read-only `zotero.sqlite` online snapshot sync + instant `.base` filtering by Domain, IF, Annotations, and Status |
| **PDF highlights & note traceability** | Highlights trapped inside PDFs; scrolling 15 pages to verify one claim while writing | Native PDF reader with `multiply` highlights, intra-page TOC/figure coordinate jump, and 1-click jump from Memory Cards |
| **Semantic recall & AI hallucination** | Remembering a method but not the keyword; LLMs inventing citations or numbers | Zero-API local `potion-multilingual-128M` + `sqlite-vec` hybrid search + 16 MCP tools grounded in Tier-1 page coordinates |
| **Setup & OCR re-parsing cost** | Half a day debugging Python/conda; paying twice when OCR parsers improve | Rust daemon auto-bootstraps isolated `uv` Python 3.12 + decoupled [`PaperForge-ocr`](https://github.com/LLLin000/PaperForge-ocr) caches Tier-0 truth for free local upgrades |
| **Vault performance & privacy** | Putting thousands of cache files in your vault slows Obsidian startup; plaintext `.env` leaks keys | Hidden `.paperforge/` keeps Obsidian's indexer fast; credentials live in OS Keyring; collision guard protects existing folders |

---

## Companion Ecosystem: `PaperForge` × [`PaperForge-ocr`](https://github.com/LLLin000/PaperForge-ocr)

PaperForge separates the **research workbench** from the **academic OCR structuring engine** into two dedicated repositories:

| Repository | License | Role |
| :--- | :--- | :--- |
| **`LLLin000/PaperForge`** *(this repo, `v2.0.37`)* | `CC BY-NC-SA 4.0` | Full Obsidian × Zotero × Rust Daemon × Hybrid Search × 16-Tool MCP research workbench. Manages vault sync, UI, SQLite/vector indexes, credentials, and agent workflows. |
| **[`LLLin000/PaperForge-ocr`](https://github.com/LLLin000/PaperForge-ocr)** *(`v0.1.5`)* | `Apache-2.0` | Standalone, zero-host-coupling, ML-first academic document structuring engine. Handles 5-layer frozen IR (`L1→L5`), fast XY-Cut++ multi-column ordering, hybrid ONNX+NPZ role/object arbitration, and figure/table association & cropping on pure `pypdfium2` (zero `PyMuPDF`). |

### How They Work Together

1. **Pinned Companion Wheel & Unified Checksums (Zero Manual Install)**
   - [`paperforge/integrations/pfocr/ocr-engine.lock.json`](paperforge/integrations/pfocr/ocr-engine.lock.json) pins the exact `paperforge-ocr` version (`0.1.5`), compatibility protocol (`v2`), model bundle (`2026.12.11-v7-voe-unified`), commit SHA, and `wheel_sha256`.
   - Every PaperForge GitHub Release bundles **both** `paperforge-*.whl` and `paperforge_ocr-*.whl` under a single `checksums.txt`. The Express Setup installer verifies SHA-256 and caches the companion wheel locally (0-byte cache hit on minor updates).
2. **Parse Once, Upgrade Forever at Zero OCR Cost (`Tier-0` Truth Cache)**
   - `PaperForge-ocr` runs a strict 5-layer frozen IR pipeline: `L1 Observation → L2 Evidence → L3 Candidate → L4 Decision → L5 Projection`.
   - Raw cloud OCR observations (`Tier-0`) are permanently cached locally under `.paperforge/ocr/<key>/`. When `PaperForge-ocr` ships better multi-column ordering, Roman-numeral figure matching, or cross-page table pairing, PaperForge detects affected papers via bitmask signal fingerprints and rebuilds Markdown, TOC, and figure crops **locally at zero API cost** (`paperforge ocr --structure-only` or one click in Control Center).
3. **Zero-Risk Engine Routing**
   - PaperForge integrates `paperforge_ocr` through a thin adapter (`paperforge/integrations/pfocr/`), with `PAPERFORGE_OCR_ENGINE=auto|pfocr|legacy` (`auto` by default) for instant fallback if needed.

### `PaperForge-ocr v0.1.5` Measured Benchmarks

Measured on pure Apache-2.0 `PdfiumBackend` across a **187-paper dual-track evaluation** and **300-paper extreme corpus stress test**:

| Metric | Measured Result |
| :--- | :--- |
| **Role Classification Macro-F1** | `0.7451` (Raw OCR) → **`0.9768`** (`+23.17 pt`) |
| **Header / Footer Chrome Suppression** | **`100.00%`** (Blind-100 & Track B) |
| **Body Recall / `inner_text` Leakage** | **`98.27%`** recall (axis/panel label leakage cut `68.94% → 19.70%`) |
| **Figure & Table Association (SoM)** | Complete figure `0.0274 → 0.6381`; Table pairing **`0.6341`** |
| **Cold Post-Processing Speed** | P50 **`215.76 ms/page`** (`5.55×` speedup) |
| **Cached Local Rebuild Speed** | P50 **`106.12 ms/page`** (`11.29×` speedup via L2 `evidence_cache.json`) |
| **Peak Memory (RSS)** | **`210.2 MB`** (`-42%` vs. legacy `PyMuPDF`) |
| **Stability & Determinism** | **`0 crashes`** across 300 extreme papers · **`20/20`** byte-identical reruns |

<details>
<summary>Using PaperForge-ocr standalone (without Obsidian or Zotero)</summary>

If you only need academic PDF evidence extraction, XY-Cut++ layout ordering, and figure/table cropping in your own Python pipeline, check out [`LLLin000/PaperForge-ocr`](https://github.com/LLLin000/PaperForge-ocr) (`Apache-2.0`). It ships its own standalone CLI (`paperforge-ocr doctor --json`, `parse`, `rebuild`, `export`, `schema`) with zero Obsidian or Zotero dependencies.

For full architectural details of the 5-layer IR and host adapter, see [`docs/ocr/paperforge-ocr-engine.md`](docs/ocr/paperforge-ocr-engine.md).

</details>

---

## Feature Showcase

### 1. Direct `zotero.sqlite` Sync + Native Obsidian Base Workbench
- Connects directly to `zotero.sqlite` via read-only online backup snapshots — never locks Zotero and requires no Better BibTeX export scripts.
- Organizes your entire library inside a single native Obsidian `.base` workbench: filter and sort in milliseconds by **Domain, Collection, Impact Factor (IF), Annotation & Memory count, and Index / Deep-Read status**.
- Collection sidebars display a real-time funnel (**Total → PDF Ready → OCR Done → Deep Read**) with one-click batch parsing and sync.

<p align="center">
  <img src="docs/images/showcase-01-workbench.png" alt="PaperForge Base Workbench and Collection Sidebar" width="100%" />
  <br />
  <sub><em>Live Obsidian capture (4K):</em> Native <code>.base</code> library view with real-time Domain, IF, Annotation counts, and Collection OCR pipeline sidebar.</sub>
</p>

---

### 2. Desktop-Grade PDF Reader: Dual-Layer Annotations & Intra-Page Coordinate Jump
- **Zero-reflow cursor-anchored zoom (`25%–400%`)**: `Ctrl + Wheel` scales smoothly via CSS transform preview before crisp re-render (`Shift + Wheel` pans wide tables, clicking `%` resets to `100%`), with bounded viewport canvas eviction so 100-page PDFs stay lightweight.
- **Crisp text on top, highlighter strip underneath**: True `mix-blend-mode: multiply` ink blending keeps PDF typography razor-sharp across highlights, underlines, strikethroughs, freehand ink, shapes, and sticky notes.
- **Exact intra-page TOC & figure jumps**: Clicking any section heading or figure/table in the OCR outline scrolls directly to its normalized `[x0, y0, x1, y1]` coordinate and highlights the target with a non-overlapping margin flash indicator.
- **Human + AI collaboration without clutter**: AI deep-reading findings land as soft dotted evidence boxes — click **Adopt as my highlight** or **Save to Research Memory**, or jump straight from any memory card back to the source paragraph.

<p align="center">
  <img src="docs/images/showcase-02-pdf-reading.png" alt="PaperForge PDF Reader with Hierarchical TOC, Multiply Highlights, and Living Paper Memory" width="100%" />
  <br />
  <sub><em>Live Obsidian capture (4K):</em> OCR-parsed hierarchical TOC (left), <code>multiply</code> highlights + AI evidence hover card (center), and 6-dimension Living Paper Memory (right).</sub>
</p>

---

### 3. Zero-API Local Hybrid Search × 16 Native MCP Tools × 6-Dimension Living Paper Memory
- **Search by research question, not brittle keywords**: Ships a fast local multilingual embedding engine (`minishlab/potion-multilingual-128M` + Stage-2 local reranker) that indexes your library on CPU in seconds with **zero API cost**, combining SQLite FTS5 + `sqlite-vec` across **body paragraphs and extracted figure/table captions**.
- **Related Papers Graph**: Discovers related literature via local centroid k-NN, citation mentions, and metadata affinity with explicit bridge evidence.
- **Compounding research memory**: Captures and lets you inline-edit **6 structured dimensions** (*Overview, Study Logic & Hypothesis, Experimental Methods & Parameters, Clever Techniques, Limitations & Caveats, Follow-up Ideas*) ready to reuse when drafting manuscripts or grants.

<p align="center">
  <img src="docs/images/showcase-03-search-memory.png" alt="PaperForge Local Zero-API Hybrid Search and Dark Mode Reading" width="100%" />
  <br />
  <sub><em>Live Obsidian capture (4K, Dark Theme):</em> Floating hybrid semantic search drawer returning instant hits alongside the active PDF reader.</sub>
</p>

---

### 4. Zero-Terminal Setup × 5-Tab Control Center × Storage Governance
- **One-click runtime bootstrap**: The native Rust daemon (`paperforge-daemon`) automatically installs portable `uv`, an isolated Python 3.12 runtime, and the verified `paperforge-ocr` companion wheel under `~/.paperforge/`, leaving your system Python untouched.
- **Automatic incremental vectorization**: Every completed OCR job automatically builds incremental semantic embeddings at chunk granularity.
- **Transparent storage governance**: Inspect disk usage across library index, page cache, backups, and `.paperforge/trash/` inside the 5-tab Control Center, with hold-to-empty safety.

<p align="center">
  <img src="docs/images/showcase-04-control-center.png" alt="PaperForge 5-Tab Control Center, Zero-Cost OCR Upgrade, and Storage Governance" width="100%" />
  <br />
  <sub><em>Live Obsidian capture (4K):</em> 5-tab Control Center showing live Rust daemon status, 952/972 parsed papers, and local offline <code>potion-multilingual-128M</code> indexing.</sub>
</p>

---

## System Requirements & Installation

| Requirement | Supported Targets |
| :--- | :--- |
| **Operating System** | Windows (`x64`, `ARM64`), macOS (`Apple Silicon`, `Intel`), Linux (`x64`, `ARM64`) |
| **Obsidian Desktop** | `>= 1.11.4` (Desktop only; uses native Obsidian Bases) |
| **Zotero** | Zotero `6 / 7 / 8` (local `zotero.sqlite`; zero Better BibTeX required) |
| **Python (CLI only)** | `>= 3.11` (Obsidian Express Setup auto-manages isolated Python 3.12 via `uv`) |

### Option A — Obsidian Express Setup (Recommended, 3 Steps, Zero Terminal)

1. **Install the plugin** *(Obsidian Community Plugins Store submission is pending review — use BRAT or manual release files today)*:
   - **Recommended (BRAT)**: Install via **BRAT** using `https://github.com/LLLin000/PaperForge`, **or**
   - **Manual Release Install**: Download `main.js`, `manifest.json`, and `styles.css` from [GitHub Releases](https://github.com/LLLin000/PaperForge/releases) into `<vault>/.obsidian/plugins/paperforge/`, then enable **PaperForge** in **Settings → Community Plugins**.
2. **One-click setup**: Open **Settings → PaperForge → Overview**, click **Enable Engine & Sync Library**, and select your Zotero data directory (`zotero.sqlite`). PaperForge automatically installs the verified Rust daemon, isolated Python runtime + `paperforge-ocr`, syncs your library, and builds the local semantic index.
3. **Start reading**: Open `Bases/Literature Hub.base`, filter to your target papers, and click any row to launch the unified PDF + TOC + Research Memory workspace.

### Option B — Standalone CLI / Headless Server

```bash
pip install "paperforge[vector]"
paperforge setup --modular
paperforge auth set ocr
paperforge sync
paperforge ocr
paperforge status --json
```

### Option C — One-Prompt AI Agent Assisted Setup

Paste this prompt into Claude Code, Cursor, Codex, or OpenCode:

```
Install PaperForge in this vault by following:
https://raw.githubusercontent.com/LLLin000/PaperForge/master/docs/ai-agent-setup-guide.md
```

*(Chinese prompt guide: [`docs/ai-agent-setup-guide-zh.md`](docs/ai-agent-setup-guide-zh.md))*

<details>
<summary>Supported Embedding Providers & Optional OCR / JCR Keys</summary>

| Provider | Mode | Notes |
| :--- | :--- | :--- |
| **Local Built-in ONNX** *(default)* | Offline · Free | `minishlab/potion-multilingual-128M` (256-dim) or `onnx-community/gte-multilingual-base`, paired with local Stage-2 reranking |
| **Local Ollama** | Offline · Free | `http://127.0.0.1:11434/v1` (`bge-m3`, `qwen3-embedding`, `nomic-embed-text`) |
| **SiliconFlow** | Cloud · Free Tier | `BAAI/bge-m3`, `Qwen/Qwen3-Embedding-8B`, `BAAI/bge-large-zh-v1.5` |
| **Alibaba DashScope** | Cloud · BYOK | `text-embedding-v4`, `text-embedding-v3` |
| **Zhipu AI** | Cloud · BYOK | `embedding-3`, `embedding-2` |
| **OpenAI** | Cloud · BYOK | `text-embedding-3-small`, `text-embedding-3-large` |
| **Custom OpenAI-Compatible** | BYOK | OneAPI, institutional gateways, or custom endpoints |

- **OCR Parsing (Optional)**: Open **Settings → PaperForge → Modules → Document Parsing (OCR)** and enter your PaddleOCR API token.
- **Exact JCR Metrics (Optional)**: Open **Settings → PaperForge → Modules → Journal Metrics** and enter an EasyScholar key to upgrade open-source estimates (`≈`) to exact JCR Impact Factors & quartiles.

</details>

---

## AI Agent Integration (16 Native MCP Tools & Skills)

Connect **Claude Code, Cursor, Codex, OpenCode, Windsurf, Cline, GitHub Copilot, Augment, or Trae** to your library via the native Rust MCP server (`paperforge-daemon --mcp`):

```bash
paperforge-daemon mcp-install --vault <VAULT_DIR> --platform claude
paperforge-daemon mcp-check --vault <VAULT_DIR> --platform claude --probe-mcp
paperforge-daemon skill-sync-all
```

Inside your AI Agent chat, use:
- `/pf-deep <zotero_key>` — Run a Keshav 3-pass deep reading that writes verifiable AI evidence boxes onto exact PDF coordinates and updates 6-dimension Living Paper Memory.
- `/pf-paper <zotero_key>` — Source-grounded Q&A anchored to `[p.N·anchor_id]` and cropped figures.
- `/pf-sync`, `/pf-ocr`, `/pf-status` — Trigger incremental library sync, OCR, or inspect pipeline health.

### Anti-Hallucination Design: 3-Tier Epistemic Authority

PaperForge prevents old AI summaries from drifting or contaminating new conclusions:
1. **Tier 1 (Primary Source — Highest Authority)**: Exact `[p.N·anchor_id]` fulltext, OCR structure tree, figure/table catalogs, and visual PDF PNG crops (`paperforge_read_paper`, `paperforge_view_pdf`).
2. **Tier 2 (User Intent)**: Your own PDF highlights, sticky notes, and questions.
3. **Tier 3 (Folded Secondary Reference)**: Historical `living_memory`, prior AI annotations, and `reading_log` entries — returned as collapsed IDs on `paperforge_paper_board` and hydrated only on demand via `paperforge_pull`.

<details>
<summary>Complete Reference: All 16 Native MCP Tools</summary>

| Category | Tool Name | Purpose |
| :--- | :--- | :--- |
| **Session & Discovery** | `paperforge_brief` | Fast session handoff: vault paths, runtime health, active jobs, library stats, capabilities, and actionable hints |
| | `paperforge_search` | Metadata FTS5 search over title, abstract, authors, journal, domain, and collections |
| | `paperforge_library_query` | Filtered, paginated SQLite SSOT library snapshot (Base table view) |
| | `paperforge_related` | Discover related papers via local centroid k-NN, citation mentions, and metadata affinity |
| **Board & Primary Source** | `paperforge_paper_board` | Single-paper blackboard enforcing Tier 1 / Tier 2 / Tier 3 epistemic separation |
| | `paperforge_pull` | Lazy pull-by-ID hydration for folded memory facets, annotations, logs, or structure objects |
| | `paperforge_paper_context` | Full single-paper context pack (compatibility fallback) |
| | `paperforge_read_paper` | Page-range & section reading with `[p.N·anchor_id]` tags (falls back to native PDF before OCR) |
| | `paperforge_view_pdf` | Visual inspection returning cropped figure/table PNGs or on-demand crisp PDF page renders |
| | `paperforge_retrieve` | Fulltext evidence retrieval across body units and `sqlite-vec` embeddings (`deep=true` forces BM25) |
| **Annotations, Deep Read & Memory** | `paperforge_annotate_batch` | `dry_run` + `strict` coordinate pre-verification & atomic write of AI PDF highlights / visual Mermaid/SVG cards |
| | `paperforge_annotations` | List user/AI sidecar annotations, adopt AI marks as user highlights, clear lens, or delete |
| | `paperforge_deep_read` | Shell-free 3-pass deep-reading lifecycle (`prepare`, `validate`, `finalize`) updating `deep_reading_status: "done"` |
| | `paperforge_memory_refine` | Evolve Living Paper Memory Card dimensions (standard 6 facets, custom facets, or batch updates) |
| | `paperforge_log_write` | Persist `reading_log` (with `context` & physical-page provenance), `project_log`, or reusable `methodology` cards |
| **Pipeline Control** | `paperforge_job` | Inspect or trigger `status`, `index` (two-phase confirmation), `ocr`, `embed`, `sync`, `reconcile`, or `cancel` |

</details>

---

## System Architecture & Vault Layout

### Three-Layer Runtime

| Component | Artifact | Core Responsibilities | Location |
| :--- | :--- | :--- | :--- |
| **Obsidian Plugin** | `main.js` + `manifest.json` + `styles.css` | Thin-client UI: `.base` workbench, `multiply` PDF reader, Companion, 5-tab Control Center | `<vault>/.obsidian/plugins/paperforge/` |
| **Native Rust Daemon** | `paperforge-daemon` (6-platform binary) | Zero-Python fast-path (`base-snapshot`, `search`, `paper-board`, `config`), `--mcp` server (16 tools), job supervisor & self-healing | `~/.paperforge/bin/` |
| **Managed Python Core + OCR** | `paperforge` + `paperforge-ocr` (`uv` Python 3.12) | Read-only `zotero.sqlite` sync, `PaperForge-ocr` V3 structuring & figure extraction, SQLite FTS5 + `sqlite-vec` hybrid retrieval | `~/.paperforge/runtime/` |

### Vault & Home Directory Layout

```
<ObsidianVault>/
├── Bases/                         # Native Obsidian .base views (Literature Hub.base)
├── Resources/
│   └── Literature/                # Markdown literature notes & Living Paper Memory cards
└── .paperforge/                   # Hidden from Obsidian indexer (zero startup drag)
    ├── indexes/
    │   └── paperforge.db          # SQLite SSOT + FTS5 + sqlite-vec embeddings
    ├── ocr/<key>/                 # Tier-0 raw OCR truth, L2 cache, fulltext & cropped figures
    └── trash/                     # Safe soft-delete & version rollback recovery

~/.paperforge/                     # Shared local runtime across vaults
├── bin/                           # SHA-256 verified paperforge-daemon binary + .daemon-meta.json
├── runtime/                       # Isolated uv + Python 3.12 + paperforge + paperforge-ocr
└── models/                        # Local ONNX models (potion-multilingual-128M + reranker)
```

> **Folder-Collision Protection**: If your vault already has top-level `Bases/` or `Resources/` folders containing personal notes, PaperForge automatically isolates its output under `PaperForge/Bases/` and `PaperForge/Resources/` without touching existing files.

```mermaid
flowchart TB
    UI["Obsidian Plugin (Thin-Client UI: Base Workbench, Dual-Layer PDF Reader, Companion, Control Center)"]
    Daemon["Native Rust Daemon (paperforge-daemon: 6-Platform Binary, Fast-Path Queries, Job Supervisor)"]
    Core["Managed Python 3.12 Core via uv (paperforge: Zotero Sync, Hybrid Retrieval, Living Memory)"]
    OCR["Companion Engine: PaperForge-ocr v0.1.5 (5-Layer Frozen IR, XY-Cut++, ONNX+NPZ Arbiter, PdfiumBackend)"]
    Agents["AI Agents (Claude Code, Cursor, Codex, OpenCode, Windsurf) via 16 Native MCP Tools"]
    Zotero["Zotero Data Dir (zotero.sqlite Read-Only Snapshot + PDFs)"]
    Vault["Vault Hidden Store (.paperforge/: SQLite FTS5, sqlite-vec, Tier-0 OCR Cache, Trash)"]
    Keyring["OS Keyring (Optional BYOK: PaddleOCR, EasyScholar, Cloud Embedding Keys)"]

    UI <--> Daemon
    Agents <--> Daemon
    Daemon <--> Core
    Core <--> OCR
    Core --> Zotero
    Daemon <--> Vault
    Core <--> Vault
    Core --> Keyring
```

---

## Security, Privacy & Reliability

- **Read-Only Zotero Access**: Uses SQLite online backup snapshots — never opens `zotero.sqlite` for writing and never risks database corruption.
- **OS Keyring Credential Storage**: OCR, embedding, and JCR keys live in Windows Credential Manager, macOS Keychain, or Linux Secret Service (`keyring`), never plaintext files.
- **SHA-256 Verified Binaries & Companion Wheels**: Release assets (`paperforge-daemon`, `paperforge`, `paperforge-ocr`) are verified against `checksums.txt` before execution, with Windows quarantine diagnostics.
- **Safe Recovery & Non-Destructive Sync**: Soft deletions move artifacts to `.paperforge/trash/`; vault folder-collision guards isolate `PaperForge/` paths when `Bases/` or `Resources/` already contain user files.

---

## FAQ

<details>
<summary>1. What is the relationship between PaperForge and PaperForge-ocr? Do I need to install PaperForge-ocr separately?</summary>

**No separate installation is needed.** [`PaperForge-ocr`](https://github.com/LLLin000/PaperForge-ocr) (`Apache-2.0`) is the standalone ML-first OCR structuring, layout ordering, and figure/table association engine extracted from PaperForge. Every PaperForge release automatically bundles `paperforge_ocr-*.whl` as a SHA-256-verified companion wheel inside `~/.paperforge/runtime/`. You only need to visit `PaperForge-ocr` directly if you want to embed its standalone PDF/OCR parser into a separate Python project without Obsidian or Zotero.

</details>

<details>
<summary>2. Does PaperForge require Better BibTeX or modify my Zotero database?</summary>

No. PaperForge reads `zotero.sqlite` through read-only online backup snapshots and never modifies your Zotero library or requires Better BibTeX.

</details>

<details>
<summary>3. Can I use PaperForge completely free without any cloud API keys?</summary>

Yes. Zotero sync, the `.base` workbench, native PDF reading and highlights, Tier-1 offline born-digital PDF text extraction (`native_pdf` via `pypdfium2`), local semantic search (`potion-multilingual-128M` + `sqlite-vec`), local Ollama embeddings, and all 16 MCP tools work 100% offline with zero API keys. Cloud keys are only needed if you opt into cloud layout OCR (PaddleOCR for scanned PDFs, complex equations & figure crops), cloud embedding APIs, or exact EasyScholar JCR metrics.

</details>

<details>
<summary>4. Will importing 1,000+ papers slow down Obsidian startup?</summary>

No. All SQLite databases, vector indexes, and OCR caches live inside hidden `.paperforge/`, which Obsidian's file indexer ignores. The `.base` workbench queries precomputed snapshots through the Rust daemon fast-path in milliseconds.

</details>

<details>
<summary>5. What happens when PaperForge-ocr releases a better parser — do I have to pay for cloud OCR again?</summary>

No. Raw Tier-0 OCR observations are cached permanently in `.paperforge/ocr/<key>/`. PaperForge detects papers affected by parser improvements and regenerates heading trees, figure/table matches, and Markdown locally at zero API cost.

</details>

<details>
<summary>6. Can I use PaperForge CLI or MCP without Obsidian?</summary>

Yes. Install `pip install "paperforge[vector]"` and use the `paperforge` CLI or `paperforge-daemon --mcp` headlessly on Windows, macOS, or Linux.

</details>

---

## Documentation

| Topic | Document |
| :--- | :--- |
| Quickstart tutorial (CN) | [Getting Started](docs/getting-started.md) |
| Full user manual (CN) | [User Manual](docs/user-manual.md) |
| CLI, Rust Daemon & MCP command reference | [Commands Reference](docs/COMMANDS.md) |
| Standalone / headless installation guide | [Installation Guide](INSTALLATION.md) |
| `PaperForge-ocr` 5-layer IR & companion wheel architecture | [PaperForge-ocr Engine](docs/ocr/paperforge-ocr-engine.md) |
| Install & update architecture blueprint | [Install & Update Architecture](docs/INSTALL-AND-UPDATE-ARCHITECTURE.md) |
| Upgrade & migration guide | [Update & Upgrade Guide](docs/update-upgrade.md) |
| Troubleshooting | [Troubleshooting](docs/troubleshooting.md) |
| Release notes | [Changelog](CHANGELOG.md) |
| AI Agent collaboration rules | [AGENTS.md](AGENTS.md) |

---

## License & Acknowledgments

- **License**: PaperForge is licensed under [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) (non-commercial use). Its standalone companion engine [`PaperForge-ocr`](https://github.com/LLLin000/PaperForge-ocr) is licensed under `Apache-2.0`.
- **Acknowledgments**: Built on [Obsidian](https://obsidian.md), [Zotero](https://www.zotero.org/), [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR), [pypdfium2](https://github.com/pypdfium2-team/pypdfium2), [sqlite-vec](https://github.com/asg017/sqlite-vec), and [Model2Vec](https://github.com/MinishLab/model2vec).
