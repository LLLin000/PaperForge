# PaperForge 安装配置指南 — 面向 LLM Agent（简体中文）

> **IMPORTANT**：请直接读取本文档全文，不要摘要跳过命令参数或安全红线。
>
> **架构基线（`v2.1.14`，ADR-024）**：PaperForge 已全面运行在 **100% Zero-Python 纯 Rust 内核**（`paperforge-daemon` + 4 个伴生二进制）之上。**严禁**执行 `pip install paperforge`、安装 `uv`/虚拟环境、要求安装 Better BibTeX，或将 API Key 明文写入 `.env`。
>
> 人类用户安装参考见 [INSTALLATION.md](../INSTALLATION.md)。

---

## 给人类用户

将下面这段指令直接复制发送给 Claude Code、Codex、Cursor 或 Windsurf：

```
请严格按照以下指南在当前 Vault 中配置 PaperForge：
https://raw.githubusercontent.com/LLLin000/PaperForge/master/docs/ai-agent-setup-guide-zh.md
```

---

## 给 AI Agent 的执行步骤

请按顺序逐步执行，每完成一步向用户汇报结果。**全程使用中文与用户交流。**

### Step 0：先收集必要信息（动手前必须确认）

修改任何文件前，先向用户确认以下 4 项：

1. **Obsidian Vault 绝对路径（`<vault>`）**：要求提供完整绝对路径（不猜测、不接受相对路径）。
2. **AI Agent 宿主平台（`<platform>`）**：确认接入目标：
   - `claude`（Claude Code — `.mcp.json`）
   - `codex`（Codex CLI — 输出 `[mcp_servers.paperforge]` TOML 配置段）
   - `cursor`（Cursor — `.cursor/mcp.json`）
   - `windsurf`（Windsurf — `.mcp.json`）
   - `opencode`（OpenCode — `opencode.json`）
   - 其他支持标识：`github_copilot`、`cline`、`augment`、`trae`
3. **Zotero 数据目录（`<zotero_dir>`）**：检查 `~/Zotero/zotero.sqlite` 是否存在，让用户确认或提供包含 `zotero.sqlite` 与 `storage/` 的完整路径。**不再需要 Better BibTeX。**
4. **可选 BYOK 服务**：明确告知用户——Zotero 只读同步、PaperForge Hub、7+1 开源文献抓取、PDF 阅读批注、`native_pdf` 离线提取、首日即用本地 ONNX 语义检索（`potion-multilingual-128M`）以及全部 **16 个原生 MCP 工具** 均 **100% 免费离线可用**；询问是否先跳过云端密钥（PaddleOCR / MinerU、EasyScholar `.cc`、翻译 LLM、云端向量），后续随时在 Obsidian 设置中写入系统钥匙串。

---

### Step 1：检查或部署 `paperforge-daemon`（零 Python）

检查 Obsidian Express Setup 是否已将 `paperforge-daemon`（Windows 为 `.exe`）安装至 `~/.paperforge/bin/`：

```bash
# macOS / Linux
~/.paperforge/bin/paperforge-daemon --version

# Windows (PowerShell)
& "$env:USERPROFILE\.paperforge\bin\paperforge-daemon.exe" --version
```

若尚未安装：
- **推荐路径**：请用户在 Obsidian 桌面端（`>= 1.11.4`）通过 BRAT（`https://github.com/LLLin000/PaperForge`）或 [GitHub Releases](https://github.com/LLLin000/PaperForge/releases) 安装 PaperForge 插件，打开 **设置 → PaperForge → 概览** 点击 **「一键启用引擎并同步文献库」**。插件会自动下载并校验 `paperforge-daemon` 及全部 4 个纯 Rust 伴生二进制（`paperforge-ocr-rs v0.2.2`、`paperforge-trans v0.4.4`、`paperforge-fetch v0.1.7`、`paperforge-embed v0.2.0`）到 `~/.paperforge/bin/`。
- **无头 / 纯命令行路径**：从 [GitHub Releases](https://github.com/LLLin000/PaperForge/releases) 下载对应平台的 `paperforge-daemon` 与 `checksums.txt`，核验 SHA-256 后放入 `~/.paperforge/bin/`。

---

### Step 2：校验 Vault 初始化状态（`paperforge.json`）

运行冷启动预检确认 `<vault>/paperforge.json` 就绪：

```bash
paperforge-daemon agent-brief --vault "<vault>"
```

- 若尚未生成 `paperforge.json`，请通过 Obsidian **设置 → PaperForge → Express Setup** 完成初始化（选择 `<zotero_dir>` 与导入集合），或生成 Schema v2 的 `paperforge.json`（默认 `system_dir: ".paperforge"`，绝不写入任何密钥）。
- **目录冲突保护**：若 `<vault>/Bases` 或 `<vault>/Resources` 已包含用户原有个人笔记，PaperForge 会自动隔离到 `PaperForge/Bases` 与 `PaperForge/Resources`。

---

### Step 3：安装并真实探活原生 MCP 服务端（16 个工具）

按用户平台写入 MCP 配置：

```bash
paperforge-daemon mcp-install --vault "<vault>" --platform <platform>
```

- **Claude Code / Cursor / Windsurf / OpenCode**：无损合并写入 `.mcp.json` / `.cursor/mcp.json` / `opencode.json`，绝不覆盖用户已有其他 MCP 服务。
- **Codex**：运行以下命令获取标准 TOML 片段：
  ```bash
  paperforge-daemon mcp-config --vault "<vault>" --platform codex
  ```
  并将输出中的 `[mcp_servers.paperforge]` 配置段写入 `~/.codex/config.toml`。

随后执行真实 JSON-RPC 握手自检：

```bash
paperforge-daemon mcp-check --vault "<vault>" --platform <platform> --probe-mcp
```

确认返回 `"ok": true` 且全部 **16 个原生 MCP 工具**（包含 `paperforge_brief`、`paperforge_paper_board`、`paperforge_pull`、`paperforge_retrieve`、`paperforge_related`、`paperforge_deep_read`、`paperforge_job`）均可正常响应。

---

### Step 4：同步零依赖离线 Agent Skills

将离线 Skills 压缩包（`paperforge-skills-<tag>.tar.gz`，辅助脚本仅用标准库、零第三方依赖）同步到 Skill Hub 与本机所有 Agent 目录：

```bash
paperforge-daemon skill sync-hub
paperforge-daemon skill-sync-all
```

---

### Step 5：安全配置可选 API 密钥（仅限系统钥匙串）

严禁将 API Key 写入 `.env`、`paperforge.json`、命令行历史或聊天记录：
- **推荐方式**：请用户在 Obsidian **设置 → PaperForge**（Tab 2 / Tab 3 / Tab 4）中填写可选密钥（OCR、Embedding、EasyScholar `.cc`、翻译 LLM），自动加密存入 Windows 凭据管理器、macOS 钥匙串或 Linux Secret Service。
- **无头环境**：通过守护进程 `auth set <ocr|embed|easyscholar>` 从标准输入写入钥匙串，不通过命令行参数明文传递。

---

### Step 6：最终验收汇报

向用户逐项确认以下 4 项均通过：
1. `~/.paperforge/bin/paperforge-daemon --version` 正常输出 `v2.1.14`（或最新正式版）。
2. `paperforge-daemon agent-brief --vault "<vault>"` 返回成功，库统计与模块能力正常。
3. `paperforge-daemon mcp-check --vault "<vault>" --platform <platform> --probe-mcp` 真实 MCP 握手通过且暴露全部 16 个工具。
4. `paperforge-daemon skill-sync-all` 同步完成，可在 Agent 中直接使用 `/pf-deep`、`/pf-paper`、`/pf-sync`、`/pf-ocr` 与 `/pf-status`。
