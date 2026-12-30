# /pf-status

## Purpose

查看 PaperForge 当前安装与运行状态（Zero-Python Rust Core）。

`paperforge-daemon status` 会检查：

- 原生 Rust 核心与伴生二进制状态（`paperforge-daemon`、`paperforge-ocr-rs`、`paperforge-embed`、`paperforge-trans`、`paperforge-fetch`）
- 配置文件与系统凭据（`paperforge.json`、系统 Keyring 密钥状态）
- Vault 路径连通性（`.paperforge/`、`Resources/`、文献目录与 Zotero 数据目录）
- SQLite 主索引（`paperforge.db`）与 OCR / 向量索引进度

## CLI Equivalent

```bash
paperforge-daemon status --vault .
```

如需机器可读 JSON 输出（供 AI Agent / 自动化脚本解析）：

```bash
paperforge-daemon status --vault . --json
```

或运行深度体检与自愈检查：

```bash
paperforge-daemon doctor --vault . --json
```

## Prerequisites

无特殊前置条件。此命令为只读诊断入口，无需 Python 环境，即使在配置尚未完成时也会尽量输出可用诊断信息。

## Arguments

| 参数 | 必需 | 说明 |
|------|------|------|
| `--vault <PATH>` | 否 | 指定 Vault 根目录（默认当前目录） |
| `--json` | 否 | 以标准 JSON 信封输出诊断结果 |

## Example

```bash
# 检查当前目录的 Vault 状态
paperforge-daemon status

# 检查指定 Vault 的状态并输出 JSON
paperforge-daemon status --vault /path/to/vault --json
```

## Output

典型输出示例：

```
PaperForge v2.1.14 (Zero-Python Rust Core)
==========================================

[引擎与伴生组件检查]
✓ paperforge-daemon: v2.1.14 (native Rust)
✓ paperforge-ocr-rs: v0.2.2 (~/.paperforge/bin/)
✓ paperforge-embed:  v0.2.0 (potion-multilingual-128M ready)
✓ paperforge-trans:  v0.4.4 (~/.paperforge/bin/)
✓ paperforge-fetch:  v0.1.7 (~/.paperforge/bin/)

[配置与凭据检查]
✓ paperforge.json: 存在且有效 (schema v2)
✓ Keyring (OCR / Trans / Embed): 已安全存储于系统密钥链

[路径检查]
✓ system_dir: .paperforge/
✓ indexes: .paperforge/indexes/paperforge.db
✓ literature: Resources/Literature/
✓ Zotero: 已检测到原生 SQLite 数据目录

[数据检查]
✓ papers: 150 篇文献（SQLite FTS5 + Organizer 课题树就绪）
✓ OCR / 语义索引: 150/150 已就绪

状态: 一切正常 ✅
```

## Error Handling

### 配置缺失
- **表现**：`✗ paperforge.json: 未找到`
- **解决**：在 Obsidian 插件中运行「一键安装 / Express Setup」，或执行 `paperforge-daemon doctor --vault . --json` 查看缺失项

### Zotero 数据目录未找到
- **表现**：`✗ Zotero: 未检测到 zotero.sqlite`
- **解决**：在 Obsidian 插件设置 → 「Zotero 同步」中确认 Zotero 数据目录路径（无需强制安装 Better BibTeX）

### 伴生二进制缺失或损坏
- **表现**：`✗ paperforge-ocr-rs / paperforge-embed / paperforge-trans / paperforge-fetch: 未安装`
- **解决**：在 Obsidian 插件设置 → 「引擎与更新」或对应功能页点击重新安装/修复，自动下载并校验 SHA-256

### API 密钥未配置
- **表现**：`✗ OCR / 翻译凭据未设置`
- **解决**：在 Obsidian 插件设置中填写对应服务密钥，或通过 `paperforge-daemon auth set <service>` 写入系统 Keyring（不再使用明文 `.env`）

## Platform Notes

### OpenCode / Claude Code / Codex (MCP)

> `/pf-status` 对应原生 Rust CLI `paperforge-daemon status` 与 MCP 工具 `paperforge_status`。
>
> AI Agent 优先通过 MCP 调用 `paperforge_status` 获取结构化库状态；若 MCP 尚未连接，可在终端运行 `paperforge-daemon status --vault . --json` 完成诊断。

## See Also

- [pf-sync](pf-sync.md) — 文献同步
- [pf-ocr](pf-ocr.md) — OCR 提取
- [AGENTS.md](../../AGENTS.md) — 完整代理操作规范与架构规则
- [docs/COMMANDS.md](../../docs/COMMANDS.md) — 命令总览与矩阵
