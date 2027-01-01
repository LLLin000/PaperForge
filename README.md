<div align="center">

<img src="docs/images/paperforge-banner.png" alt="PaperForge banner" width="100%" />

<h1>PaperForge</h1>

<p><strong>铸知识为器，启洞见之明。</strong> · <em>Forge Knowledge, Empower Insight.</em></p>

<p>
  <a href="https://github.com/LLLin000/PaperForge/releases"><img src="https://img.shields.io/github/v/release/LLLin000/PaperForge?style=for-the-badge&label=PaperForge" alt="PaperForge Release" /></a>
  <a href="https://github.com/LLLin000/PaperForge/releases"><img src="https://img.shields.io/badge/Zero--Python-Rust_Core_(6_Platforms)-EA580C?style=for-the-badge&logo=rust&logoColor=white" alt="Zero-Python Rust Core" /></a>
  <a href="https://github.com/LLLin000/PaperForge-ocr"><img src="https://img.shields.io/badge/Companions-ocr_v0.2.2_%7C_trans_v0.4.4_%7C_fetch_v0.1.7_%7C_embed_v0.2.0-0EA5E9?style=for-the-badge" alt="Companion Rust Binaries" /></a>
  <a href="https://obsidian.md"><img src="https://img.shields.io/badge/Obsidian-%3E%3D1.11.4-7C3AED?style=for-the-badge&logo=obsidian&logoColor=white" alt="Obsidian Plugin" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-CC--BY--NC--SA--4.0-lightgreen?style=for-the-badge" alt="License" /></a>
</p>

<p>
  <a href="README.zh.md">简体中文</a> · <strong>English</strong>
</p>

<p>
  <a href="#overview-free-local-core-vs-optional-byok">Overview</a> ·
  <a href="#zero-python-rust-companion-ecosystem">Rust Companions</a> ·
  <a href="#feature-showcase">Features</a> ·
  <a href="#system-requirements--installation">Quick Start</a> ·
  <a href="#ai-agent-integration-16-native-mcp-tools--zero-dep-skills">MCP &amp; Agents</a> ·
  <a href="#system-architecture--vault-layout">Architecture</a> ·
  <a href="#security-privacy--reliability">Security</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="#documentation">Docs</a>
</p>

<p>
  <strong>PaperForge turns Obsidian + Zotero into a unified, zero-Python, evidence-grounded literature discovery, bilingual reading, and research-memory workbench.</strong><br />
  Discover and fetch PDFs (including campus WebVPN unlock), organize projects in unified SQLite, read with 4-mode live bilingual translation and reflowable reconstruction, annotate losslessly, search semantically from Day 1, and connect AI agents via <strong>16 native MCP tools</strong> — all powered by a single native Rust daemon and 4 SHA-256-verified companion binaries.
</p>

</div>

---

## Overview: Free Local Core vs. Optional BYOK

PaperForge (`v2.1.14`, **ADR-024 Zero-Python Rust Core**) requires **zero Python, zero `uv`, and zero `pip`**. Everything runs natively through `paperforge-daemon` and 4 companion Rust binaries under `~/.paperforge/bin/`. Cloud services are strictly **optional Bring-Your-Own-Key (BYOK)** stored encrypted in your OS Keyring.

| Tier | What Works | Requirements |
| :--- | :--- | :--- |
| **100% Free & Local-First Core** | • **Read-only `zotero.sqlite` snapshot sync** (no Better BibTeX, never locks Zotero)<br />• **PaperForge Hub** (`[Table \| Cards]` toggle, collapsible `224px` unified SQLite Organizer `我的课题` + `pf-inbox` triage, Bottom Floating Selection Dock, `38×38` Floating Action Orb)<br />• **Built-in 7+1 Source Fetch & Campus WebVPN Chrome Unlock** (`paperforge-fetch v0.1.7`: 7 default OA/TDM/metadata sources + optional SemanticScholar, one-click Zotero & project filing)<br />• **Desktop-grade PDF Reader + Reflowable Reconstruct Reader** (`25%–400%` cursor-anchored zoom, `multiply` highlights, Oklab exact-bbox dark mode, dual-layer Human/AI annotations, `paperforge-reconstruct` reflowable reader)<br />• **Day-1 Local ONNX Semantic Search** (`paperforge-embed v0.2.0` embeds `:meta_abstract` immediately after `sync` using `potion-multilingual-128M`, auto-upgrading to fulltext chunks post-OCR) + SQLite FTS5 + TF-IDF `related`<br />• **Offline Born-Digital PDF Parsing** (`native_pdf` in `paperforge-ocr-rs v0.2.2`) & local Ollama translation/embeddings<br />• **16 Native MCP Tools** (incl. shell-free `paperforge_deep_read`) across Claude Code, Codex (TOML), Cursor, Windsurf & zero-dependency offline Skills<br />• Open-source journal IF estimates (`≈`), Vault migration barrier & `.paperforge/trash/` recovery | Obsidian Desktop `>= 1.11.4` + Zotero `6 / 7 / 8` (zero Python required) |
| **Optional BYOK Enhancements** | • **Cloud Layout OCR**: PaddleOCR / MinerU API feeds `paperforge-ocr-rs v0.2.2` for scanned PDFs, complex equations, hierarchical outlines & figure/table crops (Tier-0 cached locally for zero-cost local rebuilds)<br />• **Live Bilingual PDF Translation**: OpenAI-compatible LLM or local Ollama powers `paperforge-trans v0.4.4` across 4 reading modes (`original` / `overlay` / `bilingual` / `side_by_side` + `Alt` peek)<br />• **Cloud Embeddings**: SiliconFlow, DashScope, Zhipu AI, OpenAI, or custom OpenAI-compatible gateway<br />• **Exact JCR Metrics**: EasyScholar (`.cc` with 4-layer anti-ban protection) upgrades `≈` estimates to exact JCR Impact Factors & quartiles | API keys encrypted in OS Keyring (never plaintext `.env`) |

---

## Zero-Python Rust Companion Ecosystem

PaperForge (`v2.1.14`) separates the desktop workbench/daemon from 4 specialized, SHA-256-verified Rust companion binaries auto-managed under `~/.paperforge/bin/` (zero manual install):

| Component / Repository | Pinned Version | License | Role |
| :--- | :---: | :---: | :--- |
| **`LLLin000/PaperForge`** *(this repo)* | **`v2.1.14`** | `CC BY-NC-SA 4.0` | Obsidian Plugin (`paperforge/plugin/`), Native Rust Daemon (`crates/paperforge-daemon/`), Reflowable Reconstructor (`crates/paperforge-reconstruct/`), and zero-dependency Agent Skills (`paperforge/skills/`) |
| **[`LLLin000/PaperForge-ocr`](https://github.com/LLLin000/PaperForge-ocr)** | **`v0.2.2`** | `Apache-2.0` | Pure Rust `paperforge-ocr-rs`: 5-layer frozen IR (`L1→L5`), XY-Cut++ multi-column ordering, bundled ML arbiter, figure/table cropping, `native_pdf` offline extraction & zero-cost local rebuilds (`20/20` byte-deterministic) |
| **[`LLLin000/PaperForge-trans`](https://github.com/LLLin000/PaperForge-trans)** | **`v0.4.4`** | `Apache-2.0` | Pure Rust `paperforge-trans`: 4-mode live bilingual PDF translation layout (`trans-layout.<lang>.json`) & translated PDF generation, reusing sibling `paperforge-ocr-rs` |
| **[`LLLin000/paperforge-fetch`](https://github.com/LLLin000/paperforge-fetch)** | **`v0.1.7`** | `Apache-2.0` | Pure Rust `paperforge-fetch`: 7 default OA/TDM/metadata sources + optional SemanticScholar (`7+1`), campus WebVPN Chrome unlock, JATS fulltext & automatic Zotero collection filing |
| **[`LLLin000/PaperForge-embed`](https://github.com/LLLin000/PaperForge-embed)** | **`v0.2.0`** | `Apache-2.0` | Pure Rust `paperforge-embed`: persistent `--stdio serve` local ONNX engine (`potion-multilingual-128M`) delivering Day-1 `:meta_abstract` and post-OCR fulltext semantic retrieval |
| **[`LLLin000/PaperForge-sdk`](https://github.com/LLLin000/PaperForge-sdk)** | **`v0.3.1`** | `Apache-2.0` | Shared Rust schemas, coordinate grounding (`paperforge-ground`), read-only Zotero reader (`paperforge-zotero`), and `paperforge-formats` |

---

## Feature Showcase

### 1. PaperForge Hub (`[Table | Cards]`), Unified SQLite Organizer & Read-Only Zotero Sync
- **Lock-free `zotero.sqlite` Sync**: Connects via read-only online snapshots — never locks Zotero and never requires Better BibTeX.
- **Unified SQLite Organizer (`我的课题` + `pf-inbox`)**: Organize papers into nested project folders inside `paperforge.db` (`<0.5ms` ACID transactions, **0 vector rebuilds on moves**, atomic `.paperforge/config/org-snapshot.json` mirror, selective `projects: [...]` frontmatter projection on affected notes only), keeping Zotero collections strictly read-only.
- **Hub `[Table | Cards]` + Floating Action Dock + `38×38` Floating Orb**: Switch between virtualized 2,000+ row tables and visual cards, batch-act from the Bottom Floating Selection Dock (`Move to Project`, `Export`, `Build Index` via native `ocr`, `Fetch Missing PDF`), and access search, fetch, active queue, or bilingual controls anywhere from the `38×38` Floating Action Orb.
- **EasyScholar `.cc` 4-Layer Anti-Ban**: Targets `www.easyscholar.cc` with 90-day hit / 7-day miss SQLite cache, `0.35s` pacing, `25`-journal per-sync cap with backfill, and `15m` circuit breaker.

<p align="center">
  <img src="docs/images/showcase-01-workbench.png" alt="PaperForge Hub Workbench and Organizer Sidebar" width="100%" />
  <br />
  <sub><em>Obsidian workbench view:</em> Native <code>.base</code> library table with Domain, Impact Factor, Annotation counts, and pipeline sidebar.</sub>
</p>

---

### 2. Desktop-Grade PDF Reader, 4-Mode Live Bilingual Translation & Reflowable Reconstruct Reader
- **PDF.js-Grade Viewport Engine (`25%–400%`)**: `Ctrl + Wheel` cursor-anchored zoom with 2-tier Hi-Res tiles (`>= 1.85×`), single-row `40px` toolbar, `Shift + Wheel` horizontal panning, and exact-bbox Oklab dark mode that preserves histology/fluorescence/medical figures in true color.
- **4-Mode Live Bilingual Translation (`paperforge-trans v0.4.4`)**: Toggle seamlessly between **`Original`**, **`Overlay`** (in-place translated blocks protecting figures/tables/equations), **`Bilingual`** (interleaved), and **`Side-by-Side`** (synchronized dual-pane zoom & scroll) — hold **`Alt`** anytime to peek at the original English text.
- **Reflowable Reconstruct Reader (`crates/paperforge-reconstruct/`)**: Reconstructs dense multi-column PDFs and JATS XML into a clean, reflowable bilingual reading view with clinical tables and clean EN/ZH separation.
- **Lossless Dual-Layer Annotations**: True `mix-blend-mode: multiply` highlights saved in `<workspace>/annotations.jsonl` + SQLite without modifying PDF bytes, paired with persistent Undo toasts (`ToastQueue`) and 1-click adoption of AI deep-reading evidence boxes.

<p align="center">
  <img src="docs/images/showcase-02-pdf-reading.png" alt="PaperForge PDF Reader with TOC, Multiply Highlights, and Living Paper Memory" width="100%" />
  <br />
  <sub><em>PDF reading workspace:</em> Hierarchical OCR outline, <code>multiply</code> highlights + AI evidence cards, and 6-dimension Living Paper Memory.</sub>
</p>

---

### 3. Built-In 7+1 Source Literature Fetch & Campus WebVPN Chrome Unlock
- **Federated Discovery & Batch Fetch (`paperforge-fetch v0.1.7`)**: Search and fetch PDFs/JATS directly inside Obsidian (via Floating Orb Fetch Popover or Hub `Fetch Missing PDF`) across **7 default sources + optional SemanticScholar** (`7+1`), supporting DOI/PMID/arXiv/title queries and `.bib`/`.ris` drag-drop.
- **Campus WebVPN Chrome Unlock**: Configure your university WebVPN or publisher login once in Settings Tab 5 (`Fetch & WebVPN`); when an article hits a paywall or WAF challenge, click **Unlock in Chrome** to complete login interactively, automatically sync session status back into PaperForge, and file downloaded PDFs into Zotero collections and `我的课题`.

---

### 4. Day-1 Local ONNX Semantic Search & 6-Dimension Living Paper Memory
- **Instant Day-1 Semantic Recall (`:meta_abstract`)**: Immediately after `sync`, `paperforge-embed v0.2.0` (`potion-multilingual-128M`) embeds `Title + Authors + Journal + Abstract` locally on CPU at **zero API cost**, enabling cross-lingual CN↔EN search and Title+Abstract TF-IDF + vector `related` recommendations even before OCR runs. Once OCR completes, incremental auto-embed seamlessly upgrades papers to fulltext + figure/table chunk vectors.
- **6-Dimension Living Paper Memory**: Inline-editable structured takeaways (*Overview, Study Logic & Hypothesis, Experimental Methods & Parameters, Clever Techniques, Limitations & Caveats, Follow-up Ideas*) with version history and exact PDF coordinate back-jumps, keeping user `.md` notes clean and human-sovereign.

<p align="center">
  <img src="docs/images/showcase-03-search-memory.png" alt="PaperForge Local Zero-API Hybrid Search in Dark Mode" width="100%" />
  <br />
  <sub><em>Hybrid search drawer (Dark Theme):</em> Sub-second local FTS5 + ONNX semantic search alongside the PDF reader.</sub>
</p>

---

### 5. 6-Tab Settings v2.1, Express Setup & Safe Vault Governance
- **6-Tab Settings v2.1**: Cleanly separated across **`Overview`**, **`Library & Zotero`**, **`OCR & Embedding`**, **`Reading & Translation`**, **`Fetch & WebVPN`**, and **`Storage & Maintenance`** (with honest deferred health probes and zero fake-green states).
- **Zero-Terminal Express Setup**: Downloads and SHA-256-verifies `paperforge-daemon` + all 4 companion binaries into `~/.paperforge/bin/` using Windows-safe atomic replacement (`replaceFileAtomicWithRetry`).
- **Safe Vault Migration & Storage Explorer**: Legacy `System/PaperForge/` vaults upgrade via RAII `ExclusiveBarrierGuard` (`<3s` fast cutover + automatic rollback on failure), while Tab 6 provides storage inspection, DB compaction, and `.paperforge/trash/` recovery.

<p align="center">
  <img src="docs/images/showcase-04-control-center.png" alt="PaperForge Control Center and Settings Overview" width="100%" />
  <br />
  <sub><em>Control Center:</em> Live Rust daemon status, honest module readiness probes, and local ONNX index overview.</sub>
</p>

---

## System Requirements & Installation

| Requirement | Supported Targets |
| :--- | :--- |
| **Operating System** | Windows (`x64`, `ARM64`), macOS (`Apple Silicon`, `Intel`), Linux (`x64`, `ARM64`) |
| **Obsidian Desktop** | `>= 1.11.4` (Desktop only; uses native Obsidian Bases) |
| **Zotero** | Zotero `6 / 7 / 8` (local `zotero.sqlite`; zero Better BibTeX required) |
| **Python** | **Not required** (100% Zero-Python Rust Core) |

### Option A — Obsidian Express Setup (Recommended, 3 Steps, Zero Terminal)

1. **Install the plugin**:
   - **BRAT** (recommended while Community Plugins Store review is pending): add `https://github.com/LLLin000/PaperForge`, **or**
   - **Manual Release**: download `main.js`, `manifest.json`, and `styles.css` from [GitHub Releases](https://github.com/LLLin000/PaperForge/releases) into `<vault>/.obsidian/plugins/paperforge/`, then enable **PaperForge** in **Settings → Community Plugins**.
2. **Run Express Setup**: Open **Settings → PaperForge → Overview**, click **Enable Engine & Sync Library**, select your Zotero data directory (`zotero.sqlite`), and pick the collections to import. PaperForge downloads and verifies `paperforge-daemon` + the 4 companion Rust binaries automatically.
3. **Start Reading**: Open `Bases/PaperForge Hub.base` (or `Bases/Literature Hub.base`), filter or fetch papers, and click any item to launch the PDF + Live Translation + Companion workspace.

### Option B — Optional Standalone Daemon Binary (Headless CLI / MCP)

Download `paperforge-daemon` + `checksums.txt` from [GitHub Releases](https://github.com/LLLin000/PaperForge/releases) into `~/.paperforge/bin/`:

```bash
paperforge-daemon --version
paperforge-daemon agent-brief --vault <VAULT_DIR>
paperforge-daemon mcp-install --vault <VAULT_DIR> --platform claude
paperforge-daemon mcp-check --vault <VAULT_DIR> --platform claude --probe-mcp
```

### Option C — One-Prompt AI Agent Assisted Setup

Paste this prompt into Claude Code, Codex, Cursor, or Windsurf:

```
Install and configure PaperForge in this vault by following:
https://raw.githubusercontent.com/LLLin000/PaperForge/master/docs/ai-agent-setup-guide.md
```

*(Chinese guide: [`docs/ai-agent-setup-guide-zh.md`](docs/ai-agent-setup-guide-zh.md))*

---

## AI Agent Integration (16 Native MCP Tools & Zero-Dep Skills)

Connect **Claude Code, Codex (TOML), Cursor, and Windsurf** (as well as OpenCode, Cline, and GitHub Copilot) directly to the native Rust MCP server (`paperforge-daemon --mcp`):

```bash
paperforge-daemon mcp-install --vault <VAULT_DIR> --platform claude   # or codex | cursor | windsurf | opencode
paperforge-daemon mcp-check --vault <VAULT_DIR> --platform claude --probe-mcp
paperforge-daemon skill sync-hub
paperforge-daemon skill-sync-all
```

Skills ship as a deterministic offline release tarball (`paperforge-skills-<tag>.tar.gz`, downloaded automatically by Obsidian when no source repo is present) using zero external Python packages (`python3 -I` stdlib-only helpers). Inside your AI agent:
- `/pf-deep <zotero_key>` — Keshav 3-pass deep reading with coordinate-grounded AI annotations and 6-dimension Living Paper Memory.
- `/pf-paper <zotero_key>` — Source-grounded Q&A anchored to `[p.N·anchor_id]` and cropped figures.
- `/pf-sync`, `/pf-ocr`, `/pf-status` — Trigger native Rust sync, OCR, or inspect pipeline health.

### Anti-Hallucination Design: 3-Tier Epistemic Authority

1. **Tier 1 (Primary Source — Highest Authority)**: Exact `[p.N·anchor_id]` fulltext, OCR structure tree, figure/table catalogs, and visual PDF PNG crops (`paperforge_read_paper`, `paperforge_view_pdf`).
2. **Tier 2 (User Intent)**: Your own PDF highlights, sticky notes, and questions.
3. **Tier 3 (Folded Secondary Reference)**: Historical `living_memory`, prior AI annotations, and `reading_log` entries — returned as collapsed IDs on `paperforge_paper_board` and hydrated on demand via `paperforge_pull`.

<details>
<summary>Complete Reference: All 16 Native MCP Tools</summary>

| Category | Tool Name | Purpose |
| :--- | :--- | :--- |
| **Session & Discovery** | `paperforge_brief` | Fast session preflight: vault paths, runtime health, active jobs, library stats, collections, capabilities, and optional paper snapshot |
| | `paperforge_search` | Metadata FTS5 search over title, abstract, authors, journal, domain, and collections |
| | `paperforge_library_query` | Filtered, paginated SQLite SSOT library snapshot (Hub table view) |
| | `paperforge_related` | Discover related papers via centroid k-NN, citation mentions, and metadata affinity |
| **Board & Primary Source** | `paperforge_paper_board` | 3-tier single-paper blackboard enforcing Tier 1 / Tier 2 / Tier 3 epistemic separation |
| | `paperforge_pull` | Lazy pull-by-ID hydration for folded memory facets, annotations, reading logs, structure nodes, or objects |
| | `paperforge_paper_context` | Full single-paper context pack (structure, fulltext path, annotations, Living Memory Card) |
| | `paperforge_read_paper` | Page-range & section reading with `[p.N·anchor_id]` tags (OCR fulltext or native PDF fallback) |
| | `paperforge_view_pdf` | Visual inspection returning cropped figure/table PNGs, bbox crops, or crisp rendered PDF pages |
| | `paperforge_retrieve` | Hybrid/BM25 fulltext evidence retrieval across body units and vectors (`deep=true` forces FTS5 BM25) |
| **Annotations, Deep Read & Memory** | `paperforge_annotate_batch` | `dry_run` + `strict` coordinate grounding & atomic write of AI PDF highlights / Mermaid & SVG visual cards |
| | `paperforge_annotations` | Manage sidecar annotations: `list`, `adopt` AI mark, `clear_agent` by lens, or `delete` |
| | `paperforge_deep_read` | Shell-free 3-pass formal-note deep-reading lifecycle (`prepare`, `validate`, `finalize`) |
| | `paperforge_memory_refine` | Update one or multiple Living Paper Memory Card facets (6 canonical or custom `^[a-z0-9_]{2,32}$`) |
| | `paperforge_log_write` | Append `reading_log` (with physical-page provenance), `project_log`, or reusable `methodology` card |
| **Pipeline Control** | `paperforge_job` | Inspect or control native Rust pipeline jobs: `status`, `ocr` (`OCR→Memory→Auto-Embed`), `embed`, `sync`, `reconcile`, or `cancel` |

</details>

---

## System Architecture & Vault Layout

### Zero-Python Three-Layer Runtime

| Component | Artifact | Core Responsibilities | Location |
| :--- | :--- | :--- | :--- |
| **Obsidian Plugin** | `main.js` + `manifest.json` + `styles.css` | Thin-client UI: PaperForge Hub (`[Table \| Cards]` + Organizer Tree), 4-Mode Bilingual PDF & Reconstruct Readers, Companion, Floating Orb, 6-Tab Settings v2.1 | `<vault>/.obsidian/plugins/paperforge/` |
| **Native Rust Daemon** | `paperforge-daemon` (6-platform binary) | JSON-RPC + duplex NDJSON control plane, Zotero SQLite sync, EasyScholar `.cc`, unified `paperforge.db` (FTS5 + Organizer + Annotations + Memory), `reconstruct` bridge, **16 MCP tools**, job supervisor | `~/.paperforge/bin/` |
| **4 Companion Rust Binaries** | `paperforge-ocr-rs`, `paperforge-trans`, `paperforge-fetch`, `paperforge-embed` | OCR structuring & cropping (`v0.2.2`), live bilingual translation (`v0.4.4`), 7+1 Fetch + WebVPN (`v0.1.7`), warm local ONNX embedding (`v0.2.0`) | `~/.paperforge/bin/` & `~/.paperforge/models/` |

### Vault & Machine Directory Layout

```text
<ObsidianVault>/
├── Bases/                         # Native Obsidian .base views (PaperForge Hub.base)
├── Resources/
│   └── Literature/                # Human-sovereign Markdown notes (<domain>/<KEY> - <slug>/<KEY>.md)
└── .paperforge/                   # Hidden from Obsidian indexer (zero startup drag)
    ├── config/org-snapshot.json   # Atomic organizer disaster-recovery mirror
    ├── indexes/paperforge.db      # Unified SQLite SSOT (papers, FTS5, org_*, annotations, memory)
    ├── ocr/<key>/                 # Tier-0 raw OCR truth, L2 cache, fulltext & cropped figures
    └── trash/                     # Safe soft-delete & version rollback recovery

~/.paperforge/                     # Shared native binaries & local models across vaults
├── bin/                           # SHA-256 verified paperforge-daemon + 4 companion binaries
├── models/                        # Local ONNX models (potion-multilingual-128M + reranker)
└── skills/paperforge/             # Zero-dependency offline Agent Skills hub
```

> **Folder-Collision Protection**: If your vault already has top-level `Bases/` or `Resources/` folders containing personal notes, PaperForge isolates its output under `PaperForge/Bases/` and `PaperForge/Resources/` without touching existing files.

```mermaid
flowchart TB
    UI["Obsidian Plugin (Hub Table/Cards, Organizer Tree, PDF + Bilingual + Reconstruct Reader, Floating Orb, 6-Tab Settings)"]
    Daemon["Native Rust Daemon (paperforge-daemon: 6-Platform Binary, SQLite SSOT, Zotero Sync, EasyScholar .cc, 16 MCP Tools)"]
    Companions["4 Companion Rust Binaries (ocr-rs v0.2.2, trans v0.4.4, fetch v0.1.7, embed v0.2.0)"]
    Agents["AI Agents (Claude Code, Codex TOML, Cursor, Windsurf) via 16 Native MCP Tools + Zero-Dep Skills"]
    Zotero["Zotero Data Dir (zotero.sqlite Read-Only Snapshot + PDFs)"]
    Vault["Vault Hidden Store (.paperforge/: paperforge.db, Tier-0 OCR Cache, org-snapshot.json, Trash)"]
    Keyring["OS Keyring (Optional BYOK: OCR, Translation LLM, Cloud Embed, EasyScholar, WebVPN)"]

    UI <--> Daemon
    Agents <--> Daemon
    Daemon <--> Companions
    Daemon --> Zotero
    Daemon <--> Vault
    Daemon --> Keyring
```

---

## Security, Privacy & Reliability

- **Read-Only Zotero Access**: Uses SQLite online backup snapshots — never opens `zotero.sqlite` for writing and works safely alongside active Zotero WAL writes.
- **OS Keyring Credential Storage**: All API keys live in Windows Credential Manager, macOS Keychain, or Linux Secret Service, never plaintext config files.
- **SHA-256 Verification & Windows Atomic Retry**: Every release binary and skills tarball is verified against `checksums.txt`; Windows updates use `replaceFileAtomicWithRetry` and OS Job Objects for zero-orphan exit when Obsidian closes.
- **Safe Recovery & Migration Barrier**: Vault upgrades lock via RAII `ExclusiveBarrierGuard` with lossless one-click rollback; all destructive cleanups route through `.paperforge/trash/`.

---

## FAQ

<details>
<summary>1. Do I need Python, Conda, or uv installed to use PaperForge?</summary>

**No.** Starting from `v2.1.11` (ADR-024), PaperForge runs 100% on a native Zero-Python Rust Core (`paperforge-daemon` + 4 companion binaries). Neither Obsidian desktop users nor headless MCP users need Python or `uv`.

</details>

<details>
<summary>2. Does PaperForge support downloading/fetching papers and campus WebVPN?</summary>

**Yes.** PaperForge integrates `paperforge-fetch v0.1.7` natively inside the Floating Action Orb and Hub (`Fetch Missing PDF`), searching **7 default OA/TDM/metadata sources + optional SemanticScholar** and supporting interactive **Chrome WebVPN / publisher unlock** with automatic Zotero collection and project filing.

</details>

<details>
<summary>3. Does PaperForge require Better BibTeX or modify my Zotero database?</summary>

**No.** PaperForge reads `zotero.sqlite` via read-only online backup snapshots and never modifies your Zotero database or requires Better BibTeX.

</details>

<details>
<summary>4. Can I use PaperForge completely free without cloud API keys?</summary>

**Yes.** Zotero sync, PaperForge Hub & unified SQLite Organizer, built-in 7+1 OA paper fetching, native PDF reading & lossless highlights, `native_pdf` offline text extraction, Day-1 local ONNX semantic search (`potion-multilingual-128M`), local Ollama translation/embeddings, and all **16 native MCP tools** work without any paid API key.

</details>

<details>
<summary>5. What happens when PaperForge-ocr releases a better parser — do I pay for cloud OCR again?</summary>

**No.** Raw Tier-0 OCR observations stay permanently cached in `.paperforge/ocr/<key>/`. When `paperforge-ocr-rs` improves layout ordering or figure matching, PaperForge rebuilds structure trees, crops, and Markdown locally at zero API cost.

</details>

<details>
<summary>6. Will importing 1,000+ papers slow down Obsidian startup?</summary>

**No.** All SQLite databases, embeddings, and OCR caches live in hidden `.paperforge/`, which Obsidian's indexer skips. The Hub virtualizes 2,000+ rows smoothly while `paperforge-daemon` serves snapshots in milliseconds.

</details>

---

## Documentation

| Topic | Document |
| :--- | :--- |
| Documentation index (CN) | [docs/README.md](docs/README.md) |
| Quickstart tutorial (CN) | [Getting Started](docs/getting-started.md) |
| Full user manual (CN) | [User Manual](docs/user-manual.md) |
| Installation guide (EN) | [INSTALLATION.md](INSTALLATION.md) |
| CLI, RPC & 16 MCP tools reference | [Commands Reference](docs/COMMANDS.md) |
| AI Agent setup guide (EN / ZH) | [English](docs/ai-agent-setup-guide.md) · [简体中文](docs/ai-agent-setup-guide-zh.md) |
| Zero-Python Rust architecture | [Architecture](docs/ARCHITECTURE.md) |
| `PaperForge-ocr` pure Rust engine | [PaperForge-ocr Engine](docs/ocr/paperforge-ocr-engine.md) |
| Install & update architecture | [Install & Update Architecture](docs/INSTALL-AND-UPDATE-ARCHITECTURE.md) |
| Upgrade & Vault migration guide | [Update & Upgrade Guide](docs/update-upgrade.md) |
| Troubleshooting | [Troubleshooting](docs/troubleshooting.md) |
| Release notes | [Changelog](CHANGELOG.md) |
| Development handoff & Decision Log | [docs/HANDOFF.md](docs/HANDOFF.md) |
| Living RFCs & XC contracts | [docs/rfcs/README.md](docs/rfcs/README.md) |
| Contributing & release SOP | [CONTRIBUTING.md](CONTRIBUTING.md) |
| AI Agent collaboration rules | [AGENTS.md](AGENTS.md) |

---

## License & Acknowledgments

- **License**: PaperForge is licensed under [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) (non-commercial use). Its standalone Rust companion engines (`PaperForge-ocr`, `PaperForge-trans`, `paperforge-fetch`, `PaperForge-embed`, `PaperForge-sdk`) are licensed under `Apache-2.0`.
- **Acknowledgments**: Built on [Obsidian](https://obsidian.md), [Zotero](https://www.zotero.org/), [PDF.js](https://mozilla.github.io/pdf.js/), [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR), [SQLite](https://www.sqlite.org/), and [Model2Vec](https://github.com/MinishLab/model2vec).
