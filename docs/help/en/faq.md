# Frequently Asked Questions

## Why is the library not ready?

The Library module needs two things: a valid Zotero data directory path (containing `zotero.sqlite`) and a successful sync run.

PaperForge reads **`zotero.sqlite` directly** via read-only online backup snapshots — **Better BibTeX (BBT) is NOT required**. Check **Settings → PaperForge → Setup / Library** to verify your Zotero data directory path, then click **Sync Library** from the Overview or Control Center.

---

## What works 100% free & offline vs. what needs optional cloud OCR?

- **100% Free & Offline Core (Zero API Keys)**:
  - Direct read-only `zotero.sqlite` sync and the native Obsidian `.base` workbench (`Bases/Literature Hub.base`).
  - Desktop-grade PDF reader with `multiply` highlights, dual-layer Human/AI annotations, and 6-dimension Living Paper Memory.
  - Fast SQLite FTS5 metadata search (titles, abstracts, authors, journals) plus **local offline born-digital PDF text extraction (`native_pdf` via `pypdfium2`)** and built-in local ONNX semantic search (`potion-multilingual-128M` + `sqlite-vec`, or local Ollama).
  - All **16 native MCP tools** for AI agent integration.
- **Optional Cloud Layout OCR (PaddleOCR BYOK)**:
  - Needed only when you want deep layout parsing for scanned PDFs, complex multi-column equations, hierarchical OCR heading trees, or cropped figure/table catalogs.
  - Raw Tier-0 OCR blocks are cached permanently inside `.paperforge/ocr/<key>/`, so future `paperforge-ocr` structural upgrades re-run locally at **zero API cost**.

---

## Why did OCR extraction fail?

OCR failures typically come from: missing PDF attachments in Zotero, corrupted or password-protected PDF files, rate limits, or PaddleOCR API key misconfiguration (when cloud OCR is selected).

Check the paper's status badge in **`Bases/Literature Hub.base`** or **Settings → PaperForge → Modules → Document Parsing (OCR)** (and run **OCR Diagnostics** if needed). Try re-running parsing on that paper, verify the PDF exists in Zotero, or switch born-digital PDFs to offline local extraction if you do not use a cloud OCR key.

---

## How do I rebuild the vector index?

Open **Settings → PaperForge → Modules → Smart Retrieval** (or the Control Center) and click **Rebuild Index**.

A rebuild may be needed after adding many papers, switching between local ONNX (`potion-multilingual-128M` / `gte-multilingual-base`), Ollama, or cloud embedding models, or when the index is marked stale. Progress streams in real time.

---

## Do I still need Better BibTeX (BBT) JSON export?

**No.** PaperForge connects directly to `zotero.sqlite` using safe read-only SQLite snapshots and never locks or modifies your Zotero database.

Better BibTeX JSON export is only retained as an optional legacy source if you explicitly switch the sync source to BBT in Settings. In default `zotero.sqlite` mode, simply click **Sync Library** whenever you add or update papers in Zotero.

---

## How do I uninstall PaperForge?

1. Disable and remove the plugin in **Obsidian Settings → Community Plugins → PaperForge** (or delete `<vault>/.obsidian/plugins/paperforge/`).
2. Remove PaperForge's hidden vault metadata directory: **`<vault>/.paperforge/`** (indexes, OCR cache, and soft-delete trash).
3. *(Optional)* Remove the shared machine runtime (`paperforge-daemon`, isolated `uv` Python, and local ONNX models) at **`~/.paperforge/`**.

Your Zotero database, original PDFs, and Markdown literature notes are never modified destructively and remain intact.

---

## Why doesn't PaperForge have built-in online paper downloading?

1. Human-controlled literature search and Zotero collection curation ensures complete, reproducible bibliographic metadata.
2. PaperForge focuses on being your local-first reading, PDF annotation, semantic memory, and MCP evidence layer on top of Zotero and Obsidian, working seamlessly alongside dedicated literature-search skills.
