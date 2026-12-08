<div align="center">

<img src="docs/images/paperforge-banner.png" alt="PaperForge banner" width="100%" />

<h1>PaperForge</h1>

<p><strong>铸知识为器，启洞见之明。</strong> · <em>Forge Knowledge, Empower Insight.</em></p>

<p>
  <a href="https://github.com/LLLin000/PaperForge/releases"><img src="https://img.shields.io/github/v/release/LLLin000/PaperForge?style=for-the-badge&label=version" alt="Version" /></a>
  <a href="https://python.org"><img src="https://img.shields.io/pypi/pyversions/paperforge?style=for-the-badge&logo=python&logoColor=white&color=3775A9" alt="Python" /></a>
  <a href="https://obsidian.md"><img src="https://img.shields.io/badge/Obsidian-Plugin-7C3AED?style=for-the-badge&logo=obsidian&logoColor=white" alt="Obsidian Plugin" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-CC--BY--NC--SA--4.0-lightgreen?style=for-the-badge" alt="License" /></a>
</p>

<p>
  <a href="README.zh.md">简体中文</a> · <strong>English</strong>
</p>

<p>
  <a href="#why-paperforge">Why PaperForge</a> ·
  <a href="#feature-showcase">Feature Showcase</a> ·
  <a href="#express-onboarding-3-steps-zero-terminal">Quick Start</a> ·
  <a href="#ai-agent-mcp--cli">AI Agent MCP</a> ·
  <a href="#architecture-at-a-glance">Architecture</a> ·
  <a href="#documentation">Docs</a>
</p>

<p>
  <strong>PaperForge turns Obsidian + Zotero into a unified, evidence-grounded literature reading and research-memory workbench.</strong><br />
  Keep every paper, figure, dual-layer PDF highlight, and structured takeaway in one fast, local-first Obsidian vault — never scattered across five apps again.
</p>

</div>

---

## Why PaperForge?

| Researcher Pain Point | Traditional Workflow | With PaperForge |
| :--- | :--- | :--- |
| **Library discovery & Zotero sync** | Fragile Better BibTeX scripts, Zotero DB locks, hunting across folders for high-IF papers | Read-only `zotero.sqlite` snapshot sync + instant `.base` filtering by Domain, IF, Annotations, and Status |
| **PDF highlights & note traceability** | Highlights trapped inside PDFs; scrolling 15 pages to verify one claim while writing | Native PDF reader with `multiply` highlights, OCR structured TOC, and 1-click coordinate jump from Memory Cards |
| **Semantic recall & AI hallucination** | Remembering a method but not the keyword; LLMs inventing citations or numbers | Zero-API local `potion-multilingual-128M` + `sqlite-vec` hybrid search + 15 MCP tools citing exact page coordinates |
| **Setup & OCR re-parsing cost** | Half a day debugging Python/conda; paying twice when OCR parsers improve | Rust daemon auto-bootstraps isolated `uv` Python 3.12 + decoupled `paperforge-ocr` caches Tier-0 blocks for free local upgrades |

---

## Feature Showcase

### 1. Hundreds of Zotero papers, but you can never find the high-impact ones you actually read?
**Direct `zotero.sqlite` Sync (Zero Better BibTeX) + Native Obsidian Base Workbench**

- Connects directly to `zotero.sqlite` via read-only online backup snapshots — never locks Zotero and requires no third-party export scripts.
- Organizes your entire library inside a single native Obsidian `.base` workbench: filter and sort in milliseconds by **Domain, Collection, Impact Factor (IF), Annotation & Memory count, and Index / Deep-Read status**.
- Collection sidebars give you a clean real-time funnel (**Total → PDF Ready → OCR Done → Deep Read**) with one-click batch parsing and sync.

<p align="center">
  <img src="docs/images/showcase-01-workbench.png" alt="PaperForge Base Workbench and Collection Sidebar" width="100%" />
  <br />
  <sub><em>Live Obsidian capture (4K):</em> Native <code>.base</code> library view with real-time Domain, IF, Annotation counts, and Collection OCR pipeline sidebar.</sub>
</p>

---

### 2. PDF highlights disconnected from your notes, forcing you to hunt through 15 pages for one sentence?
**Desktop-Grade PDF Reader: Human + AI Dual-Layer Annotations & Hierarchical TOC**

- **Native-feeling zoom & scroll**: Synchronous cursor-anchored zooming (`25%–400%`) with zero vertical bounce (`Ctrl + Wheel` zooms in place, `Shift + Wheel` pans horizontally across wide tables, clicking `%` resets to `100%`), plus bounded viewport pre-rendering so fast scrolling never leaves blank pages.
- **Crisp text on top, highlighter strip underneath**: True `mix-blend-mode: multiply` ink blending keeps PDF typography razor-sharp while supporting highlights, underlines, strikethroughs, freehand ink, shapes, and sticky notes.
- **Two-layer collaboration without clutter**: AI deep-reading findings land as soft dotted evidence boxes at exact page coordinates — click **Adopt as my highlight** or **Save to Research Memory**, or jump straight from any memory card back to the source paragraph.

<p align="center">
  <img src="docs/images/showcase-02-pdf-reading.png" alt="PaperForge PDF Reader with Hierarchical TOC, Multiply Highlights, and Living Paper Memory" width="100%" />
  <br />
  <sub><em>Live Obsidian capture (4K):</em> OCR-parsed hierarchical TOC (left), <code>multiply</code> highlights + AI evidence hover card (center), and 6-dimension Living Paper Memory (right).</sub>
</p>

---

### 3. You remember a method you read three months ago, but not the exact keyword? Tired of AI hallucinating citations?
**Zero-API Local Hybrid Search × 15 Native MCP Tools × 6-Dimension Living Paper Memory**

- **Search by research question, not brittle keywords**: Ships a fast local multilingual embedding engine (`potion-multilingual-128M` + local reranker) that indexes your library on CPU in seconds with **zero API cost**, combining SQLite FTS5 + `sqlite-vec` across both **body paragraphs and extracted figure/table captions**.
- **AI that cites exact page & table coordinates**: Connect Claude Code, Cursor, Codex, OpenCode, or Windsurf via **15 native MCP tools**. Run `/pf-deep` for a structured Keshav 3-pass reading where every claim links back to real page coordinates.
- **Compounding research memory**: Captures and lets you inline-edit **6 structured dimensions** (*Overview, Study Logic & Hypothesis, Experimental Methods & Parameters, Clever Techniques, Limitations & Caveats, Follow-up Ideas*) ready to reuse when drafting your next manuscript or grant.

<p align="center">
  <img src="docs/images/showcase-03-search-memory.png" alt="PaperForge Local Zero-API Hybrid Search and Dark Mode Reading" width="100%" />
  <br />
  <sub><em>Live Obsidian capture (4K, Dark Theme):</em> Floating hybrid semantic search drawer returning instant hits alongside the active PDF reader.</sub>
</p>

---

### 4. Tired of spending a whole afternoon debugging Python environments or paying twice when OCR parsers improve?
**Zero-Terminal Setup × Decoupled `paperforge-ocr` × Zero-Cost Local Structural Upgrades**

- **One-click runtime bootstrap**: The native Rust daemon (`paperforge-daemon`) automatically installs portable `uv` and an isolated Python 3.12 runtime under `~/.paperforge/`, leaving your system Python untouched.
- **Parse once, upgrade forever at zero OCR cost**: Powered by the decoupled `paperforge-ocr` engine, raw Tier-0 OCR blocks are permanently cached locally. Future upgrades to heading hierarchy, figure/table matching, or markdown rendering re-run **locally at zero API cost**, and incremental semantic vectors build automatically right after OCR completes.
- **Transparent local storage & OS Keyring security**: Hidden `.paperforge/` keeps Obsidian's file indexer fast; API credentials live in your OS Keyring (never plaintext `.env`); all deletions route through `.paperforge/trash/`.

<p align="center">
  <img src="docs/images/showcase-04-control-center.png" alt="PaperForge 5-Tab Control Center, Zero-Cost OCR Upgrade, and Storage Governance" width="100%" />
  <br />
  <sub><em>Live Obsidian capture (4K):</em> 5-tab Control Center showing live Rust daemon status, 952/972 parsed papers, and local offline <code>potion-multilingual-128M</code> indexing.</sub>
</p>

---

## Express Onboarding (3 Steps, Zero Terminal)

1. **Install the plugin**: Search **PaperForge** in Obsidian **Community Plugins** (or install via **BRAT** with `https://github.com/LLLin000/PaperForge`, or download `main.js`, `manifest.json`, and `styles.css` from [GitHub Releases](https://github.com/LLLin000/PaperForge/releases) into `<vault>/.obsidian/plugins/paperforge/`).
2. **One-click setup**: Open **Settings → PaperForge → Overview**, click **Enable Engine & Sync Library**, and point it to your Zotero directory. PaperForge handles the runtime, Zotero sync, and local vector index automatically.
3. **Start reading**: Open `Bases/Literature Hub.base`, filter to your target papers, and click any row to launch the unified PDF + TOC + Research Memory workspace.

<details>
<summary>Optional: Enable OCR for scanned PDFs &amp; exact JCR Impact Factors</summary>

- **OCR Parsing**: Open **Settings → PaperForge → Modules → Document Parsing (OCR)** and enter your PaddleOCR API token (stored securely in your OS Keyring).
- **Exact JCR Metrics**: Open **Settings → PaperForge → Modules → Journal Metrics** and enter an EasyScholar key to upgrade open-source journal estimates (`≈`) to exact JCR Impact Factors & quartiles.

</details>

---

## AI Agent MCP & CLI

Connect Claude Code, Cursor, Codex, OpenCode, Windsurf, or Cline to all **15 native MCP tools** and deep-reading skills:

```bash
paperforge-daemon mcp-install --vault <VAULT_DIR> --platform claude
paperforge-daemon mcp-check --vault <VAULT_DIR> --platform claude --probe-mcp
paperforge-daemon skill-sync-all
```

Inside your AI Agent chat, use `/pf-deep <zotero_key>` for 3-pass deep reading or `/pf-paper <zotero_key>` for source-grounded Q&A.

<details>
<summary>Standalone CLI / Headless Server Workflow</summary>

```bash
pip install "paperforge[vector]"
paperforge setup --modular
paperforge auth set ocr          # securely stores PaddleOCR token in OS Keyring
paperforge sync
paperforge ocr
paperforge status --json
```

</details>

---

## Architecture at a Glance

| Component | Form | Role | Location |
| :--- | :--- | :--- | :--- |
| **Obsidian Plugin** | `main.js` + `manifest.json` + `styles.css` | Thin-Client UI: single `.base` workbench, PDF dual-layer reader, Companion, 5-tab Control Center | `<vault>/.obsidian/plugins/paperforge/` |
| **Native Rust Daemon** | `paperforge-daemon` (6-platform binary) | Zero-Python fast-path (`base-snapshot`, `search`, `config`), `--mcp` server (15 tools), background job supervisor | `~/.paperforge/bin/` |
| **Managed Python Core** | `paperforge` + `paperforge-ocr` (`uv` Python 3.12) | `zotero.sqlite` read-only sync, V3 OCR & figure extraction, SQLite FTS5 + `sqlite-vec` hybrid retrieval, Living Memory Cards | `~/.paperforge/runtime/` |

---

## Documentation

| If you want to | Read |
| :--- | :--- |
| Quickstart tutorial (CN) | [Getting Started](docs/getting-started.md) |
| Full user manual (CN) | [User Manual](docs/user-manual.md) |
| CLI, Rust Daemon & MCP command reference | [Commands](docs/COMMANDS.md) |
| Standalone / headless installation details | [Installation Guide](INSTALLATION.md) |
| Troubleshooting | [Troubleshooting](docs/troubleshooting.md) |
| Update & architecture blueprint | [Install & Update Architecture](docs/INSTALL-AND-UPDATE-ARCHITECTURE.md) |
| AI Agent collaboration rules | [AGENTS.md](AGENTS.md) |

---

## License & Acknowledgments

- **License**: [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/). Non-commercial use only.
- **Acknowledgments**: Built on [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR), [Obsidian](https://obsidian.md), [Zotero](https://www.zotero.org/), and [sqlite-vec](https://github.com/asg017/sqlite-vec).
