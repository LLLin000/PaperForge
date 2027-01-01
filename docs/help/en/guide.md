# PaperForge Feature Guide (`v2.1.14`)

## Zero-Python Rust Core for Researchers & AI Agents

PaperForge runs **100% natively on Rust** (`paperforge-daemon` + 4 companion binaries: `paperforge-ocr-rs v0.2.2`, `paperforge-trans v0.4.4`, `paperforge-fetch v0.1.7`, `paperforge-embed v0.2.0`) with **zero Python, `uv`, or `pip` required**:

1. **Built-In 7+1 Fetch & Campus WebVPN Unlock (`paperforge-fetch`)** — Search and fetch papers directly inside Obsidian across **7 default OA/TDM/metadata sources + optional SemanticScholar**, unlock paywalled/institutional articles via interactive **Chrome WebVPN login**, and file PDFs directly into Zotero collections and `My Projects`.
2. **Offline `native_pdf` & Optional Cloud Layout OCR (`paperforge-ocr-rs`)** — Extract born-digital PDFs offline at zero API cost, or use optional cloud layout OCR (PaddleOCR / MinerU BYOK) for scanned PDFs, equations, and figure crops. Tier-0 OCR blocks stay cached locally so future structural upgrades rebuild at **zero API cost**.
3. **Day-1 Local ONNX Hybrid Retrieval (`paperforge-embed`)** — Immediately after `sync`, `potion-multilingual-128M` locally embeds `:meta_abstract` on CPU for instant CN↔EN semantic search and TF-IDF + vector `related` discovery, auto-upgrading to fulltext + figure/table chunks after OCR.
4. **16 Native MCP Tools & 6-Dimension Living Memory** — Connect Claude Code, Codex (TOML), Cursor, or Windsurf via `paperforge-daemon --mcp` (`paperforge_paper_board`, `paperforge_pull`, `paperforge_retrieve`, `paperforge_related`, `paperforge_deep_read`, etc.).

---

## PaperForge Hub, Unified SQLite Organizer & Read-Only Zotero Sync

- Connects directly to **`zotero.sqlite`** via read-only online snapshots (no Better BibTeX, never locks Zotero) with **EasyScholar `.cc`** 4-layer anti-ban JCR metrics.
- **`PaperForge Hub.base`** supports **`[Table | Cards]`** switching, 2,000+ row virtual scrolling, a collapsible `224px` **SQLite Organizer Tree** (`My Projects` with `<0.5ms` moves and **0 vector rebuilds** + `pf-inbox` triage + read-only Zotero Collections), a **Bottom Floating Selection Dock**, and the **`38×38` Floating Action Orb**.

---

## Desktop-Grade PDF Reader, 4-Mode Bilingual Translation & Reconstruct

- **Viewport & Dark Mode**: `Ctrl + Wheel` cursor-anchored zoom (`25%–400%`) with Hi-Res tiles, single-row `40px` toolbar, `Shift + Wheel` panning, and exact-bbox Oklab dark mode protecting histology/fluorescence figures.
- **4-Mode Live Bilingual Translation (`paperforge-trans`)**: Switch between **`Original`**, **`Overlay`**, **`Bilingual`**, and **`Side-by-Side`** (synchronized dual-pane zoom & scroll), and hold **`Alt`** anytime to peek at the original text.
- **Reflowable Reconstruct Reader**: Reflow multi-column PDFs and JATS XML into a clean single-column bilingual reading view with clinical tables.
- **Lossless Dual-Layer Annotations**: `mix-blend-mode: multiply` highlights save to `<workspace>/annotations.jsonl` + SQLite with persistent Undo toasts (`ToastQueue`) without modifying PDF bytes.

---

## 6-Tab Settings v2.1 & Agent Integration

Configure all services cleanly across **6 Settings Tabs** (`Overview`, `Library & Zotero`, `OCR & Embedding`, `Reading & Translation`, `Fetch & WebVPN`, `Storage & Maintenance`) — all keys are stored encrypted in your OS Keyring.

Connect your AI agent host from **Settings → Tab 6 → Agent Integration**, or run:

```bash
paperforge-daemon mcp-install --vault "<VAULT_DIR>" --platform claude   # or codex | cursor | windsurf
paperforge-daemon mcp-check --vault "<VAULT_DIR>" --platform claude --probe-mcp
paperforge-daemon skill sync-hub
paperforge-daemon skill-sync-all
```
