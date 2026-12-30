# Frequently Asked Questions (`v2.1.14`)

## Why is the library not ready?

The Library module needs a valid Zotero data directory (containing `zotero.sqlite` and `storage/`), at least one selected collection scope, and a completed sync.

PaperForge reads **`zotero.sqlite` directly** via read-only online backup snapshots — **Better BibTeX (BBT) is NOT required**. Open **Settings → PaperForge → Tab 2 (Library & Zotero)** to verify your Zotero path and collection scope, then click **Sync Library**.

---

## Do I need Python, Conda, or `uv` installed?

**No.** Starting with `v2.1.11` (ADR-024), PaperForge runs 100% on a **Zero-Python Rust Core** (`paperforge-daemon` + 4 companion binaries: `paperforge-ocr-rs`, `paperforge-trans`, `paperforge-fetch`, `paperforge-embed`) installed automatically in `~/.paperforge/bin/`.

---

## What works 100% free & local vs. what uses optional BYOK keys?

- **100% Free & Local-First Core (Zero API Keys)**:
  - Read-only `zotero.sqlite` sync, PaperForge Hub (`[Table | Cards]`), unified SQLite Organizer (`My Projects` / `pf-inbox`), and Floating Action Orb.
  - Built-in **7+1 source paper fetching** & campus WebVPN Chrome unlock (`paperforge-fetch`).
  - Desktop-grade PDF reader (`multiply` highlights, Oklab dark mode, dual-layer Human/AI annotations, persistent Undo) + Reflowable Reconstruct reader.
  - Offline born-digital PDF extraction (`native_pdf`), **Day-1 local ONNX semantic search** (`:meta_abstract` via `potion-multilingual-128M`), local Ollama translation/embeddings, and all **16 native MCP tools**.
- **Optional BYOK Enhancements (stored encrypted in OS Keyring)**:
  - **Cloud Layout OCR** (PaddleOCR / MinerU) for scanned PDFs, equations, and figure crops (Tier-0 cached locally for zero-cost future rebuilds).
  - **Cloud Translation LLM** or **Cloud Embeddings** (SiliconFlow, DashScope, Zhipu, OpenAI, or custom OpenAI-compatible gateways).
  - **Exact JCR Metrics** via EasyScholar (`.cc` with 4-layer anti-ban protection).

---

## How do built-in paper fetching and campus WebVPN Chrome unlock work?

Open the **`38×38` Floating Action Orb → Fetch** (or click **Fetch Missing PDF** in PaperForge Hub) to search **7 default OA/TDM/metadata sources + optional SemanticScholar**, paste DOIs/PMIDs/arXiv IDs, or drop `.bib`/`.ris` files.

Configure your university WebVPN or publisher access in **Settings → Tab 5 (Fetch & WebVPN)**. When a paywalled article reports `needs_login`, click **Unlock in Chrome** to complete login interactively — PaperForge automatically refreshes your session status, retries the download, and files the PDF into your target Zotero collection and project folder.

---

## Why did OCR extraction fail or stay on `PDF Only`?

Common causes include missing PDF attachments, encrypted/corrupted PDFs, or an invalid cloud OCR key (note: HTTP `401`/`403` auth errors keep the paper honestly in `PDF Only` rather than marking it `Needs Repair`).

Verify your PDF attachment and check **Settings → Tab 3 (OCR & Embedding)** (run **Test Connection**), or use offline **`native_pdf`** extraction for born-digital PDFs. If Tier-0 OCR data already exists locally, click **Reparse Structure** in the PDF outline to rebuild at zero API cost.

---

## How do I rebuild embeddings or check local semantic search?

`sync` automatically runs Day-1 `:meta_abstract` local ONNX embedding (`potion-multilingual-128M`), and completed OCR automatically triggers incremental fulltext embedding.

To inspect model readiness, switch between local ONNX / Ollama / cloud providers, or trigger a manual rebuild, open **Settings → Tab 3 (OCR & Embedding)**.

---

## How do I upgrade a legacy `System/PaperForge/` vault or uninstall safely?

- **Legacy Vault Migration**: Open **Settings → Tab 1 (Overview)** to run the RAII exclusive-barrier `<3s` fast cutover into `.paperforge/`, with one-click lossless rollback in **Tab 6 (Storage & Maintenance)**.
- **Uninstall**:
  1. Disable and remove the plugin in **Obsidian Settings → Community Plugins → PaperForge** (or delete `<vault>/.obsidian/plugins/paperforge/`).
  2. Delete **`<vault>/.paperforge/`** (indexes, OCR cache, and soft-delete trash).
  3. *(Optional)* Delete shared machine binaries and local models at **`~/.paperforge/`**.

Your Zotero database, original PDFs, and human-sovereign Markdown literature notes remain untouched.
