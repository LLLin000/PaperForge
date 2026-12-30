# PaperForge Installation Guide (`v2.1.14` — Zero-Python Rust Core)

> PaperForge runs 100% natively on Rust (`paperforge-daemon` + 4 companion binaries) with **zero Python, `pip`, or `uv` runtime required**.
>
> For overview and feature highlights see [README.md](README.md) / [README.zh.md](README.zh.md); for first-time walkthroughs see [docs/getting-started.md](docs/getting-started.md).

---

## 1. Obsidian Desktop + Express Setup (Recommended, Zero Terminal)

### Prerequisites
- **Obsidian Desktop** `>= 1.11.4` (Windows `x64`/`ARM64`, macOS `Apple Silicon`/`Intel`, Linux `x64`/`ARM64`)
- **Zotero** `6 / 7 / 8` (reads local `zotero.sqlite` via read-only snapshots; Better BibTeX is **not** required)

### Steps
1. **Install the Plugin**:
   - **BRAT** (recommended while Community Store listing is pending): add `https://github.com/LLLin000/PaperForge`, **or**
   - **Manual Release**: download `main.js`, `manifest.json`, and `styles.css` from [GitHub Releases](https://github.com/LLLin000/PaperForge/releases) into `<vault>/.obsidian/plugins/paperforge/` and enable **PaperForge** in **Settings → Community Plugins**.
2. **Run Express Setup**:
   - Open **Settings → PaperForge → Overview** and click **Enable Engine & Sync Library** (or switch to the guided onboarding flow).
   - Select your Zotero data directory (`zotero.sqlite` + `storage/`) and choose which collections to import.
   - PaperForge automatically downloads and SHA-256-verifies `paperforge-daemon` and the 4 Rust companion binaries (`paperforge-ocr-rs v0.2.2`, `paperforge-embed v0.2.0`, `paperforge-trans v0.4.4`, `paperforge-fetch v0.1.7`) into `~/.paperforge/bin/`.
3. **Optional BYOK Keys** (encrypted in OS Keyring, never plaintext files):
   - **Cloud OCR** (PaddleOCR / MinerU) for scanned PDFs & complex equations — configure in **Settings → PaperForge → OCR & Embedding** (`Tab 3`).
   - **Exact JCR Metrics** (EasyScholar `.cc`) — configure in **Settings → PaperForge → Library & Zotero** (`Tab 2`).
   - **Translation LLM / Ollama** — configure in **Settings → PaperForge → Reading & Translation** (`Tab 4`).
   - **Campus WebVPN / TDM Keys** — configure in **Settings → PaperForge → Fetch & WebVPN** (`Tab 5`).

---

## 2. Optional Standalone Daemon Binary (Headless CLI / MCP Server)

If you want to run PaperForge's MCP server (`16` native tools) or daemon CLI headlessly without launching Obsidian first:

1. Download the platform-matched `paperforge-daemon` binary + `checksums.txt` from [GitHub Releases](https://github.com/LLLin000/PaperForge/releases) and place it in `~/.paperforge/bin/` (verify SHA-256 before running).
2. Verify the binary and configure your AI agent host (Claude Code, Codex TOML, Cursor, Windsurf, OpenCode):
   ```bash
   paperforge-daemon --version
   paperforge-daemon mcp-install --vault <VAULT_DIR> --platform claude
   paperforge-daemon mcp-check --vault <VAULT_DIR> --platform claude --probe-mcp
   paperforge-daemon skill-sync-all
   ```
3. Store optional API keys securely in the OS Keyring via stdin/prompt (never pass secrets on the command line or store them in `.env`):
   - Configure keys in Obsidian Settings, or run `auth set <ocr|embed|easyscholar>` through the daemon RPC / CLI helper.

---

## 3. AI-Agent-Guided Setup

Paste this prompt into Claude Code, Codex, Cursor, or Windsurf:
- **English**: [docs/ai-agent-setup-guide.md](docs/ai-agent-setup-guide.md)
- **简体中文**: [docs/ai-agent-setup-guide-zh.md](docs/ai-agent-setup-guide-zh.md)

---

## Next Steps

- First-time user guide: [docs/getting-started.md](docs/getting-started.md)
- Full user manual: [docs/user-manual.md](docs/user-manual.md)
- Daemon CLI, RPC & 16 MCP tools reference: [docs/COMMANDS.md](docs/COMMANDS.md)
- Upgrade & Vault migration guide: [docs/update-upgrade.md](docs/update-upgrade.md)
- Troubleshooting: [docs/troubleshooting.md](docs/troubleshooting.md)
