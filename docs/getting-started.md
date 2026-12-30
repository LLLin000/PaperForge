# PaperForge 新手入门指南（`v2.1.14`）

> 面向终端用户。如果你刚安装完 PaperForge，按本指南 5 分钟即可完成零 Python 部署并开始文献抓取、双语精读与语义检索。

---

## 功能边界：免费本地核心 vs. 按需配置 BYOK

PaperForge **本身完全免费且 100% 零 Python 前置**（无需 Python / `uv` / `pip` / Better BibTeX）：

| 能力 | 免费本地核心（零 API Key） | 可选 BYOK 增强 |
| :--- | :---: | :---: |
| 只读直连 `zotero.sqlite` 同步 + PaperForge Hub（`[表格 \| 卡片]` + SQLite 课题树） | ✓ | ✓ |
| 内置 7+1 多源文献抓取与校园网 WebVPN Chrome 解锁（`paperforge-fetch`） | ✓ | ✓（可选 TDM Key） |
| 桌面级 PDF 阅读器 + 无损侧车批注 + 流式重构阅读器（`reconstruct`） | ✓ | ✓ |
| 首日即用本地 ONNX 语义检索（`:meta_abstract` + 全文，`potion-multilingual-128M`） | ✓ | ✓（可选云端 / Ollama） |
| 原生数字 PDF 本地离线解析（`native_pdf`） | ✓ | ✓（云端 PaddleOCR / MinerU 面向扫描版与公式图表） |
| 4 模式实时双语 PDF 翻译（`paperforge-trans`） | ✓（配合本地 Ollama） | ✓（OpenAI 兼容翻译 LLM） |
| 16 个原生 MCP 工具（含 `paperforge_deep_read`）+ 离线 Skills | ✓ | ✓ |
| 期刊影响因子（开源估算 `≈`） | ✓ | ✓（EasyScholar `.cc` 精确 JCR） |

---

## 1. 一屏极速安装（Express Setup，零命令行）

1. **安装插件**：在 Obsidian 桌面端（`>= 1.11.4`）通过 **BRAT**（`https://github.com/LLLin000/PaperForge`）或从 [GitHub Releases](https://github.com/LLLin000/PaperForge/releases) 下载 `main.js`、`manifest.json`、`styles.css` 放入 `<vault>/.obsidian/plugins/paperforge/` 并启用。
2. **一屏极速开启**：打开 **设置 → PaperForge → 概览**，点击 **「一键启用引擎并同步文献库」**（亦可切换四步引导）：
   - 自动下载并 SHA-256 校验 **`paperforge-daemon`** 及 4 个纯 Rust 伴生二进制（`paperforge-ocr-rs v0.2.2`、`paperforge-trans v0.4.4`、`paperforge-fetch v0.1.7`、`paperforge-embed v0.2.0`）到 `~/.paperforge/bin/`。
   - 自动定位本地 `Zotero/zotero.sqlite`（只读在线快照，不锁库），按分类文件夹勾选导入范围；若库根目录已存在个人 `Bases/` 或 `Resources/`，自动隔离至 `PaperForge/` 保护原有笔记。
   - 同步完成后立刻在本地生成 `:meta_abstract` ONNX 语义索引，**第一天无需跑 OCR 即可中英跨语种搜索**。

![PaperForge 控制中心概览](images/showcase-04-control-center.png)

---

## 2. 认识 6-Tab 设置中心（Settings v2.1）

| 分页 | 管理内容 |
| :--- | :--- |
| **Tab 1 · 概览（Overview）** | 顶部状态卡片 + 优先动作、引擎与 4 伴生二进制状态、快捷同步 |
| **Tab 2 · 文献库与 Zotero** | Zotero 目录与集合范围、EasyScholar `.cc` 密钥（4 层防封禁）与目录结构 |
| **Tab 3 · 解析与语义检索** | OCR 引擎（离线 `native_pdf` / 云端 PaddleOCR & MinerU）、本地 ONNX（`potion-multilingual-128M`）或云端/Ollama 向量 |
| **Tab 4 · 阅读与实时翻译** | PDF 暗色模式（Oklab 精确图框保护）、4 模式双语翻译默认视图与翻译 LLM / Ollama 配置 |
| **Tab 5 · 检索抓取与 WebVPN** | 7+1 文献源、高校 WebVPN 列表、Chrome 登录解锁与默认归档集合 |
| **Tab 6 · 存储与维护** | 空间浏览器、数据库压缩、`.paperforge/trash/` 安全回收站、老库迁移/回滚、Agent MCP（4 宿主）与开发者选项 |

> 所有 API 密钥均加密保存在操作系统钥匙串（Windows 凭据管理器 / macOS 钥匙串 / Linux Secret Service），绝不明文写入 `.env` 或 `paperforge.json`。

---

## 3. PaperForge Hub、统一 SQLite 课题树与悬浮球

![PaperForge Hub 工作台](images/showcase-01-workbench.png)

1. 打开 `Bases/PaperForge Hub.base`（或 `Bases/Literature Hub.base`），支持 **`[表格 | 卡片]`** 一键切换、2,000+ 行流畅虚拟滚动与持久化筛选条。
2. **左侧 `224px` 统一课题树**：
   - **`我的课题`**：基于统一 `paperforge.db` 管理嵌套课题文件夹（`<0.5ms` 移动、**零向量重建**、仅对受影响笔记投影 `projects: [...]`）。
   - **`pf-inbox` 收件箱**：新抓入或新同步的文献自动分流待筛查，整理入课题后自动退出收件箱。
   - **`Zotero 集合 [只读]`**：上游只读镜像，与课题整理互不冲突。
3. **底部浮动操作坞**：勾选 1 篇或多篇论文（支持 `Shift` 连选），底部浮现 **`[移入课题 ▾]`**、**`[导出 ▾]`**、**`[建立索引]`**（调用原生 Rust `ocr`：`OCR → Memory → Auto-Embed`）与 **`补抓缺失 PDF`**。
4. **右下角 `38×38` 悬浮动作球（Floating Action Orb）**：随时呼出混合语义速搜、**文献检索抓取（7+1 源 + WebVPN 解锁）**、后台任务进度环与阅读器内双语切换。

---

## 4. 阅读 PDF、4 模式实时双语翻译与流式重构

![PDF 阅读器与 6 维活研究记忆](images/showcase-02-pdf-reading.png)

- **流畅缩放与暗色保真**：`Ctrl + 滚轮` 光标锚点缩放（`25%–400%`），高倍缩放自动启用高清瓦片；暗色模式基于精确图像 XObject 框保护病理图/荧光图原色。
- **4 模式实时双语翻译**：在顶栏或悬浮球一键切换 **`原文`** / **`覆盖`** / **`双语`** / **`并排`**（左右双栏缩放滚动同步），阅读时按住 **`Alt`** 即可瞬时透视原文。
- **流式重构阅读器（`Reconstruct`）**：一键将双栏密集 PDF 或 JATS XML 重排为单栏流式双语视图与清晰临床表格。
- **无损双层批注与活记忆**：真荧光笔（`multiply`）存入 `<workspace>/annotations.jsonl` 不改动原 PDF，删除批注提供持久撤销 Toast；右侧 Companion 展示 **6 维活研究记忆** 并支持点击坐标直接跳回原文。

---

## 5. 接入 AI Agent（16 个原生 MCP 工具）

在 **Settings → Tab 6 → Agent 集成** 一键配置，或运行：

```bash
paperforge-daemon mcp-install --vault "<VAULT_DIR>" --platform claude   # 或 codex | cursor | windsurf
paperforge-daemon mcp-check --vault "<VAULT_DIR>" --platform claude --probe-mcp
paperforge-daemon skill sync-hub
paperforge-daemon skill-sync-all
```

随后即可在 Agent 中直接运行 `/pf-deep <zotero_key>`（三遍精读）、`/pf-paper <zotero_key>`（溯源问答）、`/pf-sync`、`/pf-ocr` 与 `/pf-status`。

---

## 下一步阅读

- 完整功能详解：[用户使用手册](user-manual.md)
- 命令与 16 MCP 工具速查：[命令参考](COMMANDS.md)
- 升级与老库迁移：[升级与更新指南](update-upgrade.md)
- 常见问题排查：[故障排除](troubleshooting.md)
