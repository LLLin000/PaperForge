# PaperForge Setup Guide — For LLM Agents (English)

> **IMPORTANT**: Read this file directly. Do NOT summarize away CLI flags or security constraints.
>
> **Architecture (`v2.1.14`, ADR-024)**: PaperForge runs on a **100% Zero-Python Rust Core** (`paperforge-daemon` + 4 companion binaries). Do **NOT** run `pip install paperforge`, install `uv`/virtualenvs, require Better BibTeX, or store API keys in `.env`.
>
> For human installation instructions, see [INSTALLATION.md](../INSTALLATION.md).

---

## For Humans

Paste this prompt into Claude Code, Codex, Cursor, or Windsurf:

```
Configure PaperForge in this vault by following:
https://raw.githubusercontent.com/LLLin000/PaperForge/master/docs/ai-agent-setup-guide.md
```

---

## For LLM Agents

Follow each step in order and report results after every step. **Speak to the user in English.**

### Step 0: Collect Required Information (Ask Before Executing)

Ask all four questions below before modifying any files:

1. **Obsidian Vault Path (`<vault>`)**: Ask for the absolute path to the user's Obsidian Vault (never guess or use relative paths).
2. **AI Agent Host (`<platform>`)**: Ask which host to wire up:
   - `claude` (Claude Code — `.mcp.json`)
   - `codex` (Codex CLI — prints `[mcp_servers.paperforge]` TOML snippet)
   - `cursor` (Cursor — `.cursor/mcp.json`)
   - `windsurf` (Windsurf — `.mcp.json`)
   - `opencode` (OpenCode — `opencode.json`)
   - Other supported IDs: `github_copilot`, `cline`, `augment`, `trae`
3. **Zotero Data Directory (`<zotero_dir>`)**: Check whether `~/Zotero/zotero.sqlite` exists; ask the user to confirm or provide the absolute path containing `zotero.sqlite` and `storage/`. **Better BibTeX is NOT required.**
4. **Optional BYOK Services**: Inform the user that Zotero sync, PaperForge Hub, 7+1 OA Fetch, PDF reading/annotations, `native_pdf` offline extraction, Day-1 local ONNX semantic search (`potion-multilingual-128M`), and all **16 native MCP tools** are **100% free and offline** with zero API keys. Ask whether they want to skip cloud keys for now (PaddleOCR / MinerU, EasyScholar `.cc`, Translation LLM, Cloud Embedding) and configure them later in Obsidian Settings (OS Keyring).

---

### Step 1: Verify or Install `paperforge-daemon` (Zero Python)

Check if the Obsidian Express Setup has already installed `~/.paperforge/bin/paperforge-daemon` (`.exe` on Windows):

```bash
# macOS / Linux
~/.paperforge/bin/paperforge-daemon --version

# Windows (PowerShell)
& "$env:USERPROFILE\.paperforge\bin\paperforge-daemon.exe" --version
```

If missing:
- **Recommended path**: Ask the user to install the PaperForge plugin in Obsidian Desktop (`>= 1.11.4`) via BRAT (`https://github.com/LLLin000/PaperForge`) or [GitHub Releases](https://github.com/LLLin000/PaperForge/releases), open **Settings → PaperForge → Overview**, and click **Enable Engine & Sync Library**. This automatically downloads and SHA-256-verifies `paperforge-daemon` plus all 4 companion Rust binaries (`paperforge-ocr-rs v0.2.2`, `paperforge-trans v0.4.4`, `paperforge-fetch v0.1.7`, `paperforge-embed v0.2.0`) into `~/.paperforge/bin/`.
- **Headless / CLI-only path**: Download the platform-matched `paperforge-daemon` binary and `checksums.txt` from [GitHub Releases](https://github.com/LLLin000/PaperForge/releases), verify SHA-256, and place the binary into `~/.paperforge/bin/`.

---

### Step 2: Verify Vault Initialization (`paperforge.json`)

Inspect whether `<vault>/paperforge.json` exists and passes health checks:

```bash
paperforge-daemon agent-brief --vault "<vault>"
```

- If `paperforge.json` does not exist yet, initialize it via Obsidian **Settings → PaperForge → Express Setup** (selecting `<zotero_dir>` and target Zotero collections), or write a schema-v2 `paperforge.json` pointing to `system_dir: ".paperforge"` (never put secrets in `paperforge.json`).
- **Folder-collision safety**: If `<vault>/Bases` or `<vault>/Resources` already contains unrelated personal notes, let PaperForge isolate its directories under `PaperForge/Bases` and `PaperForge/Resources`.

---

### Step 3: Install & Probe Native MCP Server (16 Tools)

Run `mcp-install` for the user's host platform:

```bash
paperforge-daemon mcp-install --vault "<vault>" --platform <platform>
```

- For **Claude Code**, **Cursor**, **Windsurf**, and **OpenCode**, this non-destructively merges `paperforge` into `.mcp.json` / `.cursor/mcp.json` / `opencode.json` without clobbering existing MCP servers.
- For **Codex**, print the generated TOML snippet via:
  ```bash
  paperforge-daemon mcp-config --vault "<vault>" --platform codex
  ```
  and add the `[mcp_servers.paperforge]` block into `~/.codex/config.toml`.

Next, run the live JSON-RPC handshake probe:

```bash
paperforge-daemon mcp-check --vault "<vault>" --platform <platform> --probe-mcp
```

Confirm `"ok": true` and all **16 native MCP tools** (including `paperforge_brief`, `paperforge_paper_board`, `paperforge_pull`, `paperforge_retrieve`, `paperforge_related`, `paperforge_deep_read`, and `paperforge_job`) are advertised.

---

### Step 4: Sync Zero-Dependency Offline Agent Skills

Deploy the zero-dependency skills bundle (packaged as `paperforge-skills-<tag>.tar.gz`, stdlib-only helpers with zero external Python packages) into the Skill Hub and detected agent directories:

```bash
paperforge-daemon skill sync-hub
paperforge-daemon skill-sync-all
```

---

### Step 5: Store Optional API Keys Safely (OS Keyring Only)

Never write API keys into `.env`, `paperforge.json`, shell history, or chat transcripts:
- **Recommended**: Have the user enter optional keys (OCR, Embedding, EasyScholar `.cc`, Translation LLM) inside Obsidian **Settings → PaperForge** (`Tab 2` / `Tab 3` / `Tab 4`), which saves directly into Windows Credential Manager, macOS Keychain, or Linux Secret Service.
- **Headless CLI**: Pipe the token via stdin into the daemon `auth set <ocr|embed|easyscholar>` route rather than passing secrets as command-line arguments.

---

### Step 6: Final Verification Checklist

Report these four verification items to the user:
1. `paperforge-daemon --version` reports `v2.1.14` (or latest release) from `~/.paperforge/bin/`.
2. `paperforge-daemon agent-brief --vault "<vault>"` succeeds and shows synced papers & healthy capabilities.
3. `paperforge-daemon mcp-check --vault "<vault>" --platform <platform> --probe-mcp` passes live MCP handshake with 16 tools.
4. `paperforge-daemon skill-sync-all` succeeds so `/pf-deep`, `/pf-paper`, `/pf-sync`, `/pf-ocr`, and `/pf-status` are ready in the agent host.
