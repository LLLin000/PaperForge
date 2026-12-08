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
  <strong>简体中文</strong> · <a href="README.md">English</a>
</p>

<p>
  <a href="#为什么选择-paperforge">为什么选择</a> ·
  <a href="#核心功能实机展示4k-原生截图">实机截图</a> ·
  <a href="#快速开始3-步零命令行">快速开始</a> ·
  <a href="#ai-agent-mcp-接入与命令行">Agent MCP</a> ·
  <a href="#三层协同架构">系统架构</a> ·
  <a href="#文档导航">文档导航</a>
</p>

<p>
  <strong>PaperForge 是专为科研工作者打造的 Obsidian × Zotero 一体化文献精读与知识沉淀工作台。</strong><br />
  把你散落在 Zotero、本地 PDF 阅读器、AI 对话框和零散笔记里的文献资产，统一收拢进一个流畅、可溯源、完全本地优先的 Obsidian 知识库。
</p>

</div>

---

## 为什么选择 PaperForge？

| 科研痛点 | 传统工作流 | 使用 PaperForge |
| :--- | :--- | :--- |
| **文献筛选与 Zotero 同步** | 折腾 Better BibTeX 导出脚本、担心锁库；按领域或影响因子找高分精读论文全靠翻文件夹 | 只读在线快照直连 `zotero.sqlite` + 原生 `.base` 工作台按领域、IF、批注数与精读状态毫秒级筛选 |
| **PDF 批注与笔记溯源** | 重点全困在 PDF 里，写论文核对一句话要翻 15 页原文 | 原生阅读器支持真荧光笔混合模式、OCR 结构化目录与记忆卡片一键锚定跳回原文页 |
| **语义检索与 AI 幻觉** | 记得读过某种方法却忘了关键词；让 AI 总结文献却经常编造页码或参数 | 零 API 费本地 `potion-multilingual-128M` + `sqlite-vec` 混合精排 + 15 个 MCP 工具附带原文坐标 |
| **环境配置与二次解析成本** | 折腾 Python/Conda 半天跑不起来；解析算法升级还要花钱重跑全库 OCR | Rust 守护进程自动部署隔离 `uv` Python 3.12 + 独立 `paperforge-ocr` 本地缓存 Tier-0 真值，零费本地升级 |

---

## 核心功能实机展示（4K 原生截图）

### 1. 文献库越攒越大，找一篇读过的文章却像大海捞针？
**免 Better BibTeX 直连 `zotero.sqlite` + 原生 Obsidian Base 文献研究台**

- 不需要折腾 Better BibTeX 导出脚本，PaperForge 通过只读在线快照直接同步你的 Zotero 文献库，不锁库、不改坏原库。
- 所有文献收敛到一套干净的 Obsidian `.base` 工作台：按 **学科领域 / 专题集合 / 影响因子（IF）/ 批注数 / 索引与精读状态** 秒级筛选与排序，一眼锁定该精读的高分文献。
- 右侧学科集合侧边栏实时呈现 **「文献总数 → PDF 就绪 → OCR 完成 → 精读完成」** 全流程进度，批量补全解析与同步一键直达。

<p align="center">
  <img src="docs/images/showcase-01-workbench.png" alt="PaperForge Base Workbench and Collection Sidebar" width="100%" />
  <br />
  <sub><em>Obsidian 4K 实机截图：</em> 原生 <code>.base</code> 文献工作台（实时领域、影响因子、批注计数与状态标签）与右侧学科集合 OCR 流水线面板。</sub>
</p>

---

### 2. PDF 划了重点找不到对应笔记，写论文时翻原句翻半天？
**原生级 PDF 精读阅读器：人机双层批注 × 真荧光笔质感 × 层级目录直达**

- **像原生桌面阅读器一样跟手**：采用同步光标锚点缩放（`25%–400%`），`Ctrl + 滚轮` 缩放不滚屏、`Shift + 滚轮` 横向看宽表、点击缩放比一键复位 `100%`，快速翻页不留空白页。
- **文字在上、色条在下**：基于 `mix-blend-mode: multiply` 的真荧光笔叠加，黑字锐利清晰，完全不糊字；支持高亮、下划线、删除线、自由画笔、几何框与便签。
- **人类批注与 AI 证据分层共存**：AI 精读标出的关键参数与局限会在原文精确坐标自动落标（虚线底纹 + 悬停卡片），你可以一键「**采纳为我的批注**」或「**写入研究记忆**」，点击任何记忆或批注卡片即刻跳回原文对应页。

<p align="center">
  <img src="docs/images/showcase-02-pdf-reading.png" alt="PaperForge PDF Reader with Hierarchical TOC, Multiply Highlights, and Living Paper Memory" width="100%" />
  <br />
  <sub><em>Obsidian 4K 实机截图：</em> 左侧 OCR 结构化目录、中间文字在上色条在下的 <code>multiply</code> 荧光批注与 AI 证据悬停卡片，以及右侧 6 维活研究记忆。</sub>
</p>

---

### 3. 记得读过某个方法，但忘了关键词怎么写？AI 读文献总爱瞎编？
**零 API 费本地混合检索 × 15 个原生 MCP 工具 × 6 维活研究记忆**

- **忘掉关键词也能搜到**：内置轻量极速本地语义模型（`potion-multilingual-128M` + 本地重排器），普通电脑 **10 秒级完成全库建向量、零 API 费用**；支持用自然科研问题直接检索 **正文段落 + 图表标题**（SQLite FTS5 + `sqlite-vec` 混合精排）。
- **让 AI 真正“带着原文坐标”帮你读**：通过 **15 个原生 MCP 工具** 一键接入 Claude Code、Cursor、Codex、OpenCode 等 Agent。输入 `/pf-deep` 执行 Keshav 三遍精读，每条结论都附带可点击的页码与图表证据链，拒绝凭空编造。
- **读过的每一篇都在复利增长**：自动沉淀并可随时行内编辑 **6 维度活研究记忆（Living Paper Memory）**——*文章概览、研究思路与逻辑链、实验技术与关键参数、研究技巧与巧思、硬伤边界与存疑、课题迁移与灵感*。写综述、写标书时直接调取，不再从零翻 PDF。

<p align="center">
  <img src="docs/images/showcase-03-search-memory.png" alt="PaperForge Local Zero-API Hybrid Search and Dark Mode Reading" width="100%" />
  <br />
  <sub><em>Obsidian 4K 实机截图（暗色主题）：</em> 悬浮混合语义检索抽屉在 Dark 模式下毫秒级召回目标论文与摘要片段，与精读界面无缝同屏。</sub>
</p>

---

### 4. 装个插件要折腾 Python 一整天？算法升级难道还要花钱重跑全库 OCR？
**零终端一键安装 × 独立 `paperforge-ocr` 引擎 × 零 OCR 费本地结构升级**

- **点一下就能用**：原生 Rust 守护进程（`paperforge-daemon`）自动下载校验便携 `uv` 与隔离 Python 3.12 运行时，完全不碰你电脑上的系统 Python。
- **一次 OCR，终身零费升级**：OCR 解析模块已独立为可热升级的 `paperforge-ocr` 引擎；原始识别真值（Tier-0）永久安全缓存于本地。当标题层级识别、图表匹配或公式排版算法更新时，**零 API 费本地增量重建**，不需要重新花钱跑云端 OCR；且每次 OCR 完成后**自动增量补全语义向量**，单单元级复用不浪费算力。
- **存储透明可控、隐私绝对本地**：隐藏目录 `.paperforge/` 收纳索引与缓存，不拖慢 Obsidian 启动；所有 API 密钥加密存入操作系统钥匙串（Keyring），绝不明文写入配置；删除或迁移都有 `.paperforge/trash/` 安全回收站兜底。

<p align="center">
  <img src="docs/images/showcase-04-control-center.png" alt="PaperForge 5-Tab Control Center, Zero-Cost OCR Upgrade, and Storage Governance" width="100%" />
  <br />
  <sub><em>Obsidian 4K 实机截图：</em> 5 页控制中心展示实时守护进程状态（972 篇已同步）、952/972 篇 OCR 解析与本地离线 <code>potion-multilingual-128M</code> 向量引擎。</sub>
</p>

---

## 快速开始（3 步，零命令行）

1. **安装插件**：在 Obsidian **社区插件市场** 搜索 **PaperForge** 安装并启用（或通过 **BRAT** 订阅 `https://github.com/LLLin000/PaperForge`，或从 [GitHub Releases](https://github.com/LLLin000/PaperForge/releases) 下载 `main.js`、`manifest.json`、`styles.css` 放入 `<vault>/.obsidian/plugins/paperforge/`）。
2. **一键启用引擎**：打开 **设置 → PaperForge → 概览**，点击 **「一键启用引擎并同步文献库」**，选择你的 Zotero 目录即可自动完成环境部署、文献同步与本地极速向量索引。
3. **开始精读**：打开 `Bases/Literature Hub.base` 筛选目标文献，点击任意条目即可进入「原文 PDF + 层级目录 + 活研究记忆」一体化精读工作台。

<details>
<summary>可选增强：配置扫描版 PDF OCR 解析与精确 JCR 影响因子</summary>

- **文献解析服务 (OCR)**：在 **设置 → PaperForge → 模块配置 → 文献解析服务 (OCR)** 中填入 PaddleOCR Token（密钥加密存入操作系统钥匙串）。
- **精确 JCR 学术指标**：在 **模块配置 → 期刊指标** 中填入 EasyScholar 密钥，可将开源估算指标（`≈`）升级为精确的 JCR 影响因子与中科院/JCR 分区。

</details>

---

## AI Agent MCP 接入与命令行

一键为 Claude Code、Cursor、Codex、OpenCode、Windsurf、Cline 等客户端安装 **15 个原生 MCP 工具** 与精读 Skills：

```bash
paperforge-daemon mcp-install --vault <VAULT_DIR> --platform claude
paperforge-daemon mcp-check --vault <VAULT_DIR> --platform claude --probe-mcp
paperforge-daemon skill-sync-all
```

在 Agent 对话中直接输入：
- `/pf-deep <zotero_key>`：执行 Keshav 三遍精读，自动回写原文证据高亮与 6 维研究记忆
- `/pf-paper <zotero_key>`：基于该篇全文与图表的可溯源交互问答

<details>
<summary>独立命令行 / 无头服务器用法</summary>

```bash
pip install "paperforge[vector]"
paperforge setup --modular
paperforge auth set ocr
paperforge sync
paperforge ocr
paperforge status --json
```

</details>

---

## 三层协同架构

| 组件 | 形态 | 核心职责 | 所在位置 |
| :--- | :--- | :--- | :--- |
| **Obsidian Plugin** | `main.js` + `manifest.json` + `styles.css` | Thin-Client 界面：原生 Base 工作台、PDF 双层阅读器、伴读面板、5 页控制中心 | `<vault>/.obsidian/plugins/paperforge/` |
| **Native Rust Daemon** | `paperforge-daemon`（6 平台原生二进制） | 零 Python 快路径（`base-snapshot`、`search`、`config`）、15 工具 `--mcp` 服务端、后台任务监督与自愈 | `~/.paperforge/bin/` |
| **Managed Python Core** | `paperforge` + `paperforge-ocr`（`uv` 托管 Python 3.12） | `zotero.sqlite` 只读同步、V3 OCR 与图表资产提取、SQLite FTS5 + `sqlite-vec` 混合检索、Living Memory Cards | `~/.paperforge/runtime/` |

---

## 文档导航

| 你想做什么 | 去看 |
| :--- | :--- |
| 快速上手教程 | [使用教程](docs/getting-started.md) |
| 完整使用手册 | [使用手册](docs/user-manual.md) |
| 查某个 CLI / Daemon / MCP 命令 | [命令参考](docs/COMMANDS.md) |
| 独立命令行安装说明 | [安装指南](INSTALLATION.md) |
| 遇到问题了 | [故障排除](docs/troubleshooting.md) |
| 安装与升级架构蓝图 | [架构蓝图](docs/INSTALL-AND-UPDATE-ARCHITECTURE.md) |
| AI Agent 协作契约 | [AGENTS.md](AGENTS.md) |

---

## 协议与致谢

- 协议：[CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)（仅限非商业使用）。
- 致谢：基于 [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR)、[Obsidian](https://obsidian.md)、[Zotero](https://www.zotero.org/) 与 [sqlite-vec](https://github.com/asg017/sqlite-vec) 构建。
