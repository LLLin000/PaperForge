# PaperForge Feature Guide

## How Agents & Researchers Use PaperForge

PaperForge provides a unified, local-first literature workbench for both researchers and AI Agents:

1. **Local-First Text Extraction & Optional Cloud Layout OCR (`paperforge-ocr`)** — Born-digital PDFs can be extracted **100% locally and offline** via `pypdfium2` (`native_pdf`, zero API keys) for immediate full-text indexing; optional cloud layout OCR (PaddleOCR BYOK) feeds the decoupled `paperforge-ocr` engine for scanned PDFs, complex equations, hierarchical outlines, and cropped figures/tables. Raw Tier-0 blocks are cached locally so future structural upgrades re-run at **zero API cost** (`--structure-only`).
2. **Zero-API Local Hybrid Retrieval** — Ships a fast built-in local multilingual embedding engine (`potion-multilingual-128M` + local ONNX reranker) paired with SQLite FTS5 + `sqlite-vec`, searching across metadata, extracted body passages, and figure/table captions with **no external API key required**, and automatically building incremental vectors after extraction/OCR.
3. **16 Native MCP Tools & 6-Dimension Living Memory** — Agents connect via the native Rust MCP server (`paperforge_paper_board`, `paperforge_pull`, `paperforge_retrieve`, `paperforge_related`, `paperforge_deep_read`, etc.) to cite exact page coordinates, run shell-free 3-pass deep reading, and write into 6-dimension Living Paper Memory.

---

## Library & Single Base Workbench

PaperForge connects directly to **`zotero.sqlite`** via read-only online backup snapshots (no Better BibTeX required) without locking Zotero. Filter and sort your entire library in `Bases/Literature Hub.base` by **Domain, Collection, Impact Factor (IF), Annotation & Memory counts, and Index / Deep-Read status**, with real-time pipeline funnels in the Collection sidebar.

---

## Desktop-Grade PDF Reader & Dual-Layer Annotations

Built on native `loadPdfJs()` inside Obsidian:

- **Cursor-anchored zoom & zero blank pages**: `Ctrl + Wheel` zooms in place (`25%–400%`) without vertical bounce, `Shift + Wheel` pans horizontally across wide tables, clicking `%` resets to `100%`, and bounded viewport pre-rendering prevents blank pages during fast scrolling.
- **Crisp text above highlighter ink**: Uses `mix-blend-mode: multiply` so PDF text stays sharp; all annotations save losslessly to `<workspace>/annotations.jsonl` and SQLite without modifying the original PDF.
- **Human + AI collaboration**: AI deep-reading findings appear as dotted evidence boxes with hover cards for 1-click **Adopt** or **Save to Research Memory**; the left TOC sidebar shows OCR sections, Figure/Table jump lists, and **Reparse Structure**.

---

## Smart Retrieval (Zero-API Out of the Box)

Built-in `potion-multilingual-128M` + FTS5 + `sqlite-vec` hybrid retrieval works out of the box at zero API cost:

- `search` — Fast metadata search across titles, abstracts, authors, journals, and domains
- `retrieve --deep` — Hybrid RRF retrieval across body passages and figure/table captions (local zero-API default, with optional cloud APIs or Ollama in Settings)
- `related` — Semantic centroid + intra-vault citation discovery with bridge evidence

---

## Agent Integration (16 Native MCP Tools)

Configure in **Settings → PaperForge → Modules → Agent Integration**, or run:

```bash
paperforge-daemon mcp-install --vault <VAULT_DIR> --platform claude
paperforge-daemon mcp-check --vault <VAULT_DIR> --platform claude --probe-mcp
paperforge-daemon skill-sync-all
```

Supports Claude Code, Cursor, Codex, OpenCode, Windsurf, GitHub Copilot, Cline, and other MCP-compatible AI agents.
