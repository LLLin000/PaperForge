<div align="center">

<img src="docs/images/paperforge-banner.png" alt="PaperForge banner" width="100%" />

<h1>PaperForge</h1>

<p><strong>铸知识为器，启洞见之明。</strong> · <em>Forge Knowledge, Empower Insight.</em></p>

<p>
  <a href="https://github.com/LLLin000/PaperForge/releases"><img src="https://img.shields.io/github/v/release/LLLin000/PaperForge?style=for-the-badge&label=PaperForge" alt="PaperForge Release" /></a>
  <a href="https://github.com/LLLin000/PaperForge/releases"><img src="https://img.shields.io/badge/Zero--Python-Rust_Core_(6_Platforms)-EA580C?style=for-the-badge&logo=rust&logoColor=white" alt="Zero-Python Rust Core" /></a>
  <a href="https://github.com/LLLin000/PaperForge-ocr"><img src="https://img.shields.io/badge/Companions-ocr_v0.2.2_%7C_trans_v0.4.4_%7C_fetch_v0.1.7_%7C_embed_v0.2.0-0EA5E9?style=for-the-badge" alt="Companion Rust Binaries" /></a>
  <a href="https://obsidian.md"><img src="https://img.shields.io/badge/Obsidian-%3E%3D1.11.4-7C3AED?style=for-the-badge&logo=obsidian&logoColor=white" alt="Obsidian Plugin" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-CC--BY--NC--SA--4.0-lightgreen?style=for-the-badge" alt="License" /></a>
</p>

<p>
  <strong>简体中文</strong> · <a href="README.md">English</a>
</p>

<p>
  <a href="#概览免费本地核心-vs-可选-byok">概览</a> ·
  <a href="#零-python-纯-rust-伴生引擎生态">伴生引擎</a> ·
  <a href="#核心功能展示">核心功能</a> ·
  <a href="#系统要求与安装">快速开始</a> ·
  <a href="#ai-agent-集成16-个原生-mcp-工具与零依赖-skills">MCP 与 Agent</a> ·
  <a href="#系统架构与目录结构">系统架构</a> ·
  <a href="#安全隐私与可靠性">安全隐私</a> ·
  <a href="#常见问题-faq">FAQ</a> ·
  <a href="#文档导航">文档导航</a>
</p>

<p>
  <strong>PaperForge 是专为科研工作者打造的零 Python、本地优先 Obsidian × Zotero 一体化文献发现、双语精读与知识沉淀工作台。</strong><br />
  一站打通多源文献抓取与校园网 WebVPN 解锁、统一 SQLite 课题整理、4 模式实时双语翻译与流式重构阅读、无损双层 PDF 批注、首日即用的本地语义检索，以及面向 AI Agent 的 <strong>16 个原生 MCP 工具</strong>——全部由单一原生 Rust 守护进程与 4 个 SHA-256 校验的伴生 Rust 二进制驱动。
</p>

</div>

---

## 概览：免费本地核心 vs. 可选 BYOK

PaperForge（`v2.1.14`，**ADR-024 Zero-Python Rust Core**）**彻底无需 Python、无需 `uv`、无需 `pip`**。全部核心引擎通过 `~/.paperforge/bin/` 下的原生 `paperforge-daemon` 与 4 个纯 Rust 伴生二进制运行；云端能力严格作为**可选的自备密钥（BYOK）增强项**，密钥全部加密保存在操作系统钥匙串中。

| 层级 | 包含能力 | 运行前提 |
| :--- | :--- | :--- |
| **100% 免费本地优先核心** | • **只读在线快照直连 `zotero.sqlite`**（免 Better BibTeX，绝不锁库）<br />• **PaperForge Hub 文献工作台**（`[表格 \| 卡片]` 视图切换、可折叠 `224px` 统一 SQLite 课题树 `我的课题` + `pf-inbox` 收件箱分流、底部浮动操作坞、`38×38` 悬浮动作球）<br />• **内置 7+1 多源文献抓取与校园网 WebVPN Chrome 解锁**（`paperforge-fetch v0.1.7`：7 个默认 OA/TDM/题录源 + 可选 SemanticScholar，一键下载并归入 Zotero 集合与课题）<br />• **桌面级 PDF 阅读器 + 重构流式阅读器**（`25%–400%` 光标锚点缩放、`multiply` 真荧光笔、精确框保护 Oklab 暗色模式、人机双层无损批注、`paperforge-reconstruct` 流式重构阅读）<br />• **首日即用本地 ONNX 语义检索**（`paperforge-embed v0.2.0` 在 `sync` 后立即以 `potion-multilingual-128M` 生成 `:meta_abstract` 向量，OCR 完成后自动升级全文分块向量）+ SQLite FTS5 + TF-IDF 关联推荐<br />• **原生数字 PDF 本地离线解析**（`paperforge-ocr-rs v0.2.2` `native_pdf`）与本地 Ollama 翻译/向量<br />• **16 个原生 MCP 工具**（含零 Shell 的 `paperforge_deep_read`），原生支持 Claude Code、Codex（TOML）、Cursor、Windsurf 与零依赖离线 Skills 包<br />• 开源期刊影响因子估算（`≈`）、安全 Vault 排他迁移屏障与 `.paperforge/trash/` 回收站 | Obsidian 桌面端 `>= 1.11.4` + Zotero `6 / 7 / 8`（零 Python 前置） |
| **可选 BYOK 增强** | • **云端版面 OCR**：PaddleOCR / MinerU API 输入交由 `paperforge-ocr-rs v0.2.2` 处理扫描版 PDF、复杂公式、多级目录树与高精度图表裁剪（Tier-0 永久缓存，日后升级零费本地重建）<br />• **实时双语 PDF 翻译**：OpenAI 兼容大模型或本地 Ollama 驱动 `paperforge-trans v0.4.4` 实现 4 模式实时翻译（`原文` / `覆盖` / `双语` / `并排` + `Alt` 透视原文）<br />• **云端向量模型**：硅基流动 SiliconFlow、阿里云百炼、智谱 AI、OpenAI 或任意 OpenAI 兼容网关<br />• **精确 JCR 学术指标**：EasyScholar（`.cc` 接口 + 4 层防封禁保护）将开源估算（`≈`）升级为精确 JCR 影响因子与分区 | API 密钥加密存于操作系统钥匙串（绝不明文存 `.env`） |

---

## 零 Python 纯 Rust 伴生引擎生态

PaperForge（`v2.1.14`）将桌面工作台/守护内核与 4 个独立的纯 Rust 伴生二进制解耦，由插件自动下载、校验 SHA-256 并托管在 `~/.paperforge/bin/`（用户零手动安装）：

| 组件 / 仓库 | 锁定版本 | 开源协议 | 职责与核心能力 |
| :--- | :---: | :---: | :--- |
| **`LLLin000/PaperForge`** *（本仓库）* | **`v2.1.14`** | `CC BY-NC-SA 4.0` | Obsidian 插件（`paperforge/plugin/`）、原生 Rust 守护进程（`crates/paperforge-daemon/`）、流式重构引擎（`crates/paperforge-reconstruct/`）与零依赖 Agent Skills（`paperforge/skills/`） |
| **[`LLLin000/PaperForge-ocr`](https://github.com/LLLin000/PaperForge-ocr)** | **`v0.2.2`** | `Apache-2.0` | 纯 Rust `paperforge-ocr-rs`：5 层冻结 IR（`L1→L5`）、XY-Cut++ 多栏重排、内置 ML 仲裁模型、图表归属裁剪、`native_pdf` 离线提取与零费本地重建（`20/20` 字节级确定性） |
| **[`LLLin000/PaperForge-trans`](https://github.com/LLLin000/PaperForge-trans)** | **`v0.4.4`** | `Apache-2.0` | 纯 Rust `paperforge-trans`：4 模式实时双语翻译版面（`trans-layout.<lang>.json`）与出版级译文 PDF 生成，直接复用同级 `paperforge-ocr-rs` |
| **[`LLLin000/paperforge-fetch`](https://github.com/LLLin000/paperforge-fetch)** | **`v0.1.7`** | `Apache-2.0` | 纯 Rust `paperforge-fetch`：7 个默认 OA/TDM/题录源 + 可选 SemanticScholar（`7+1`）、校园网 WebVPN Chrome 解锁、JATS 全文抓取与 Zotero 自动归类 |
| **[`LLLin000/PaperForge-embed`](https://github.com/LLLin000/PaperForge-embed)** | **`v0.2.0`** | `Apache-2.0` | 纯 Rust `paperforge-embed`：常驻 `--stdio serve` 本地 ONNX 语义引擎（`potion-multilingual-128M`），提供首日 `:meta_abstract` 与 OCR 后全文向量检索 |
| **[`LLLin000/PaperForge-sdk`](https://github.com/LLLin000/PaperForge-sdk)** | **`v0.3.1`** | `Apache-2.0` | 共享 Rust Schema、PDF 坐标回跳（`paperforge-ground`）、只读 Zotero 读取器（`paperforge-zotero`）与 `paperforge-formats` |

---

## 核心功能展示

### 1. PaperForge Hub（`[表格 | 卡片]`）、统一 SQLite 课题树与只读 Zotero 同步
- **无锁直连 `zotero.sqlite`**：通过只读在线快照同步，绝不锁死正在运行的 Zotero，不再依赖 Better BibTeX。
- **统一 SQLite 课题整理（`我的课题` + `pf-inbox`）**：课题文件夹与归属关系直接存储在 `paperforge.db` 中（`<0.5ms` 事务提交、**移动课题零向量重建**、原子镜像至 `.paperforge/config/org-snapshot.json`、仅对受影响 `.md` 笔记投影 `projects: [...]`），同时保持 Zotero 集合严格只读。
- **Hub `[表格 | 卡片]` + 底部浮动操作坞 + `38×38` 悬浮动作球**：2,000+ 篇大库虚拟滚动零跳顶，勾选即浮现底部操作坞（`移入课题`、`导出`、`建立索引`、`补抓缺失 PDF`）；右下角 `38×38` 悬浮球随时呼出混合检索、文献抓取、活跃队列与双语切换。
- **EasyScholar `.cc` 4 层防封禁**：直连 `www.easyscholar.cc`，内置 90 天命中 / 7 天未命中缓存、`0.35s` 请求限频、单次同步 `25` 刊上限渐进补全与 `15 分钟` 熔断冷却。

<p align="center">
  <img src="docs/images/showcase-01-workbench.png" alt="PaperForge Hub 工作台与侧栏" width="100%" />
  <br />
  <sub><em>Obsidian 实机视图：</em> 原生 <code>.base</code> 文献工作台（实时领域、影响因子、批注计数与流水线侧栏）。</sub>
</p>

---

### 2. 桌面级 PDF 阅读器、4 模式实时双语翻译与重构流式阅读器
- **PDF.js 级视口引擎（`25%–400%`）**：`Ctrl + 滚轮` 光标锚点缩放 + 2 级高清瓦片（`>= 1.85×`）、单行 `40px` 工具栏、`Shift + 滚轮` 横向看宽表，以及精确 XObject 框保护的 Oklab 暗色模式（病理切片/荧光显微/影像配图保持原色不反黑）。
- **4 模式实时双语翻译（`paperforge-trans v0.4.4`）**：一键切换 **`原文`**、**`覆盖翻译`**（原地覆盖译文并避让图表公式）、**`双语对照`** 与 **`并排翻译`**（左右双栏缩放与滚动双向防抖同步）——阅读时随时按住 **`Alt`** 瞬时透视英文原文。
- **重构流式阅读器（`crates/paperforge-reconstruct/`）**：将双栏密集 PDF 与 JATS XML 重构为清爽可重排的流式双语 HTML 阅读视图，还原临床三线表并严防中英混杂。
- **无损人机双层批注**：`mix-blend-mode: multiply` 真荧光笔叠色写入 `<workspace>/annotations.jsonl` 与 SQLite，绝不改动原 PDF；配合持久撤销 Toast（`ToastQueue`）与 AI 证据框一键采纳。

<p align="center">
  <img src="docs/images/showcase-02-pdf-reading.png" alt="PaperForge PDF 阅读器与 6 维活研究记忆" width="100%" />
  <br />
  <sub><em>PDF 精读工作区：</em> OCR 层级目录、<code>multiply</code> 真荧光批注 + AI 证据卡片与右侧 6 维活研究记忆。</sub>
</p>

---

### 3. 内置 7+1 多源文献抓取与校园网 WebVPN Chrome 解锁
- **多源检索与批量抓取（`paperforge-fetch v0.1.7`）**：在悬浮球抓取面板或 Hub `补抓缺失 PDF` 中直接跨 **7 个默认源 + 可选 SemanticScholar（`7+1`）** 模糊检索或粘贴 DOI/PMID/arXiv、拖入 `.bib`/`.ris` 批量下载全文。
- **校园网 WebVPN Chrome 解锁**：在设置第 5 页（`检索抓取与 WebVPN`）配置高校 WebVPN 或出版商登录；遇到付费墙或人机校验时点击 **「在 Chrome 中解锁」**，完成登录后会话状态自动回刷至 PaperForge，下载的 PDF 自动归档进指定 Zotero 集合与 `我的课题`。

---

### 4. 首日即用本地 ONNX 语义检索与 6 维活研究记忆
- **首日即用 `:meta_abstract` 本地语义索引**：`sync` 完成瞬间，`paperforge-embed v0.2.0`（`potion-multilingual-128M`）即可在本地 CPU 零 API 费完成「标题 + 作者 + 期刊 + 摘要」向量化，尚未跑 OCR 也能中英跨语种语义搜索并获得 TF-IDF + 向量关联文献推荐；OCR 完成后自动升级为正文与图表分块向量。
- **6 维活研究记忆（Living Paper Memory）**：支持行内编辑 *文章概览、研究思路与逻辑链、实验技术与关键参数、研究技巧与巧思、硬伤边界与存疑、课题迁移与灵感* 并保留修订历史、一键跳回 PDF 精确坐标，同时严守用户 `.md` 笔记主权不强行注入机器块。

<p align="center">
  <img src="docs/images/showcase-03-search-memory.png" alt="PaperForge 暗色主题本地混合语义检索" width="100%" />
  <br />
  <sub><em>暗色主题混合检索：</em> 毫秒级本地 FTS5 + ONNX 语义检索与 PDF 精读同屏联动。</sub>
</p>

---

### 5. 6-Tab 设置中心 v2.1、极速引导与安全库治理
- **6-Tab 设置布局 v2.1**：清晰划分为 **`概览`**、**`文献库与 Zotero`**、**`解析与语义检索`**、**`阅读与实时翻译`**、**`检索抓取与 WebVPN`**、**`存储与维护`**，全部状态探针坚持零假绿原则。
- **零终端 Express Setup**：一键下载并校验 `paperforge-daemon` 与全部 4 个伴生二进制至 `~/.paperforge/bin/`，Windows 端采用锁文件安全重试替换（`replaceFileAtomicWithRetry`）。
- **老库安全迁移与存储治理**：老版 `System/PaperForge/` 库通过 RAII `ExclusiveBarrierGuard` 排他屏障实现 `<3s` 快速切流与一键无损回滚；Tab 6 内置空间浏览器、数据库压缩与 `.paperforge/trash/` 安全回收站。

<p align="center">
  <img src="docs/images/showcase-04-control-center.png" alt="PaperForge 控制中心与设置概览" width="100%" />
  <br />
  <sub><em>控制中心：</em> 实时展示 Rust 守护进程状态、诚实模块探针与本地 ONNX 向量索引进度。</sub>
</p>

---

## 系统要求与安装

| 项目 | 支持范围 |
| :--- | :--- |
| **操作系统** | Windows（`x64`、`ARM64`）、macOS（`Apple Silicon`、`Intel`）、Linux（`x64`、`ARM64`） |
| **Obsidian 桌面端** | `>= 1.11.4`（仅桌面端；依赖原生 Obsidian Bases） |
| **Zotero** | Zotero `6 / 7 / 8`（本地 `zotero.sqlite`，无需 Better BibTeX） |
| **Python** | **完全不需要**（100% Zero-Python Rust Core） |

### 方式 A — Obsidian 一键快速安装（推荐 · 3 步零命令行）

1. **安装插件**：
   - **BRAT**（社区商店审核期间推荐）：添加 `https://github.com/LLLin000/PaperForge`，或
   - **手动下载 Release**：从 [GitHub Releases](https://github.com/LLLin000/PaperForge/releases) 下载 `main.js`、`manifest.json`、`styles.css` 放入 `<vault>/.obsidian/plugins/paperforge/`，并在 **设置 → 第三方插件** 中启用 **PaperForge**。
2. **一屏极速启用**：打开 **设置 → PaperForge → 概览**，点击 **「一键启用引擎并同步文献库」**，选择你的 Zotero 数据目录（`zotero.sqlite`）并勾选需要同步的集合。PaperForge 会自动下载校验 `paperforge-daemon` 与 4 个纯 Rust 伴生二进制。
3. **开始精读**：打开 `Bases/PaperForge Hub.base`（或 `Bases/Literature Hub.base`），筛选或抓取文献，点击任意条目即可进入 PDF + 实时双语翻译 + 伴读工作台。

### 方式 B — 独立守护进程二进制（无头 CLI / MCP 服务）

从 [GitHub Releases](https://github.com/LLLin000/PaperForge/releases) 下载对应平台的 `paperforge-daemon` 与 `checksums.txt` 放入 `~/.paperforge/bin/`：

```bash
paperforge-daemon --version
paperforge-daemon agent-brief --vault <VAULT_DIR>
paperforge-daemon mcp-install --vault <VAULT_DIR> --platform claude
paperforge-daemon mcp-check --vault <VAULT_DIR> --platform claude --probe-mcp
```

### 方式 C — AI Agent 一句话辅助配置

把下面这段话直接发给 Claude Code、Codex、Cursor 或 Windsurf：

```
请按照以下指引帮我安装配置 PaperForge：
https://raw.githubusercontent.com/LLLin000/PaperForge/master/docs/ai-agent-setup-guide-zh.md
```

*（英文指引：[`docs/ai-agent-setup-guide.md`](docs/ai-agent-setup-guide.md)）*

---

## AI Agent 集成（16 个原生 MCP 工具与零依赖 Skills）

一行命令将 **Claude Code、Codex（TOML）、Cursor、Windsurf**（以及 OpenCode、Cline、GitHub Copilot）直连原生 Rust MCP 服务端（`paperforge-daemon --mcp`）：

```bash
paperforge-daemon mcp-install --vault <VAULT_DIR> --platform claude   # 可选 codex | cursor | windsurf | opencode
paperforge-daemon mcp-check --vault <VAULT_DIR> --platform claude --probe-mcp
paperforge-daemon skill sync-hub
paperforge-daemon skill-sync-all
```

Agent Skills 以确定性离线压缩包（`paperforge-skills-<tag>.tar.gz`）随 Release 分发，无源码机器由插件自动拉取解压，配套脚本严格使用纯标准库（零第三方包）。在 Agent 对话中使用：
- `/pf-deep <zotero_key>`：执行 Keshav 三遍精读，将可溯源 AI 证据高亮落标在 PDF 原文精确坐标并演化 6 维活研究记忆。
- `/pf-paper <zotero_key>`：基于 `[p.N·anchor_id]` 与裁切原图的可溯源问答。
- `/pf-sync`、`/pf-ocr`、`/pf-status`：触发原生 Rust 同步、OCR 或查看管线健康状态。

### 防幻觉设计：三层信息权威划分

1. **Tier 1（原文与原图，最高权威）**：`[p.N·anchor_id]` 规范全文、OCR 结构树、图表清单与 PDF 原图 PNG 裁切（`paperforge_read_paper`、`paperforge_view_pdf`）。
2. **Tier 2（用户意图）**：你在 PDF 上亲手划的高亮、便签与问题。
3. **Tier 3（二手折叠参考）**：历史 `living_memory`、旧 AI 批注与 `reading_log`——在 `paperforge_paper_board` 中仅返回折叠指针，按需通过 `paperforge_pull` 懒加载。

<details>
<summary>完整参考：全部 16 个原生 MCP 工具清单</summary>

| 分类 | 工具名称 | 职责 |
| :--- | :--- | :--- |
| **会话与发现** | `paperforge_brief` | 会话预检：返回库路径、运行时健康度、活跃任务、文献统计、集合、能力清单与可选单篇快照 |
| | `paperforge_search` | 基于标题、摘要、作者、期刊、领域与集合的 FTS5 元数据检索 |
| | `paperforge_library_query` | 支持筛选与分页的 SQLite SSOT 文献库快照（对应 Hub 表格视图） |
| | `paperforge_related` | 基于质心 k-NN、引文共现与元数据亲和度发现相关论文与桥接证据 |
| **黑板与原文** | `paperforge_paper_board` | 强制隔离 Tier 1 / Tier 2 / Tier 3 信息权威的单篇认知黑板 |
| | `paperforge_pull` | 按 ID 懒加载折叠的记忆维度、批注、阅读日志、结构节点或图表对象 |
| | `paperforge_paper_context` | 读取单篇完整上下文包（结构树、全文路径、批注、活研究记忆） |
| | `paperforge_read_paper` | 按页码或章节读取 `[p.N·anchor_id]` 原文（兼容 OCR 全文与原生 PDF 回退） |
| | `paperforge_view_pdf` | 视觉检视裁切好的图表 PNG、归一化区域或整页高清渲染图 |
| | `paperforge_retrieve` | 正文与向量的混合 / BM25 证据检索（`deep=true` 强制走 FTS5 BM25） |
| **批注、精读与记忆** | `paperforge_annotate_batch` | 支持 `dry_run` + `strict` 坐标预校验与原子提交 AI PDF 批注 / Mermaid & SVG 视觉卡片 |
| | `paperforge_annotations` | 管理侧车批注：`list`、`adopt` 采纳 AI 标注、`clear_agent` 按视角清理或 `delete` |
| | `paperforge_deep_read` | 零 Shell 三阶段正式笔记精读编排（`prepare`、`validate`、`finalize`） |
| | `paperforge_memory_refine` | 原位更新 6 个标准或自定义（`^[a-z0-9_]{2,32}$`）活研究记忆维度 |
| | `paperforge_log_write` | 追加 `reading_log`（含物理页码溯源）、`project_log` 或可复用 `methodology` 卡片 |
| **任务控制** | `paperforge_job` | 查询或控制原生 Rust 后台流水线：`status`、`ocr`（`OCR→Memory→Auto-Embed`）、`embed`、`sync`、`reconcile` 或 `cancel` |

</details>

---

## 系统架构与目录结构

### 零 Python 三层协同架构

| 组件 | 产物形态 | 核心职责 | 所在位置 |
| :--- | :--- | :--- | :--- |
| **Obsidian 插件** | `main.js` + `manifest.json` + `styles.css` | Thin-Client 界面：PaperForge Hub（`[表格 \| 卡片]` + 课题树）、4 模式双语 PDF 与重构阅读器、伴读面板、悬浮球、6-Tab 设置中心 | `<vault>/.obsidian/plugins/paperforge/` |
| **原生 Rust 守护进程** | `paperforge-daemon`（6 平台单二进制） | JSON-RPC + 双工 NDJSON 控制面、Zotero SQLite 同步、EasyScholar `.cc`、统一 `paperforge.db`、`reconstruct` 桥接、**16 MCP 工具**与任务监督 | `~/.paperforge/bin/` |
| **4 个纯 Rust 伴生二进制** | `paperforge-ocr-rs`、`paperforge-trans`、`paperforge-fetch`、`paperforge-embed` | 版面结构化与裁图（`v0.2.2`）、实时双语翻译（`v0.4.4`）、7+1 文献抓取与 WebVPN（`v0.1.7`）、常驻本地 ONNX 向量引擎（`v0.2.0`） | `~/.paperforge/bin/` 与 `~/.paperforge/models/` |

### Vault 与本机目录布局

```text
<ObsidianVault>/
├── Bases/                         # 原生 Obsidian .base 视图（PaperForge Hub.base）
├── Resources/
│   └── Literature/                # 人类主权 Markdown 笔记（<domain>/<KEY> - <slug>/<KEY>.md）
└── .paperforge/                   # 隐藏目录，不参与 Obsidian 文件索引（零启动拖慢）
    ├── config/org-snapshot.json   # 统一课题树原子灾备镜像
    ├── indexes/paperforge.db      # 统一 SQLite SSOT（题录、FTS5、课题、批注、记忆）
    ├── ocr/<key>/                 # Tier-0 原始 OCR 真值、L2 缓存、规范全文与裁切图表
    └── trash/                     # 安全软删除与版本回滚恢复区

~/.paperforge/                     # 跨库共享原生二进制与本地模型
├── bin/                           # 经 SHA-256 校验的 paperforge-daemon + 4 个伴生二进制
├── models/                        # 本地 ONNX 模型（potion-multilingual-128M + 重排器）
└── skills/paperforge/             # 零依赖离线 Agent Skills Hub
```

> **目录冲突自动保护**：如果库根目录已存在个人笔记的 `Bases/` 或 `Resources/`，PaperForge 会自动隔离至 `PaperForge/Bases/` 与 `PaperForge/Resources/`，绝不覆盖已有文件。

```mermaid
flowchart TB
    UI["Obsidian 插件 (Hub 表格/卡片, 课题树, PDF+双语+重构阅读器, 悬浮球, 6-Tab 设置)"]
    Daemon["原生 Rust 守护进程 (paperforge-daemon: 6 平台二进制, SQLite SSOT, Zotero 同步, EasyScholar .cc, 16 MCP 工具)"]
    Companions["4 个纯 Rust 伴生二进制 (ocr-rs v0.2.2, trans v0.4.4, fetch v0.1.7, embed v0.2.0)"]
    Agents["AI Agent 客户端 (Claude Code, Codex TOML, Cursor, Windsurf) 通过 16 个原生 MCP 工具 + 零依赖 Skills"]
    Zotero["Zotero 数据目录 (zotero.sqlite 只读快照 + PDF 原文)"]
    Vault["库内隐藏存储 (.paperforge/: paperforge.db, Tier-0 OCR 缓存, org-snapshot.json, 回收站)"]
    Keyring["操作系统钥匙串 (可选 BYOK: OCR, 翻译 LLM, 云端向量, EasyScholar, WebVPN)"]

    UI <--> Daemon
    Agents <--> Daemon
    Daemon <--> Companions
    Daemon --> Zotero
    Daemon <--> Vault
    Daemon --> Keyring
```

---

## 安全、隐私与可靠性

- **只读访问 Zotero**：通过 SQLite 在线备份快照同步，绝不写入 `zotero.sqlite`，即使 Zotero 正在 WAL 写入也安全无锁。
- **操作系统钥匙串托管密钥**：所有 API 密钥统一存入 Windows 凭据管理器、macOS 钥匙串或 Linux Secret Service，绝不明文落盘。
- **SHA-256 校验与 Windows 原子重试**：全部二进制与离线 Skills 包均校验 `checksums.txt`；Windows 热替换走 `replaceFileAtomicWithRetry` 并绑定 OS Job Object，关闭 Obsidian 时零孤儿进程残留。
- **安全回滚与排他迁移屏障**：老库升级全程由 RAII `ExclusiveBarrierGuard` 守护并支持一键无损回滚；所有清理与裁剪统一进入 `.paperforge/trash/`。

---

## 常见问题（FAQ）

<details>
<summary>1. 使用 PaperForge 还需要安装 Python、Conda 或 uv 吗？</summary>

**完全不需要。** 自 `v2.1.11`（ADR-024）起，PaperForge 已全面切换为 Zero-Python 纯 Rust 内核（`paperforge-daemon` + 4 个纯 Rust 伴生二进制），桌面端与无头 MCP 均无需任何 Python 运行时。

</details>

<details>
<summary>2. PaperForge 支持在线检索下载论文和校园网 WebVPN 吗？</summary>

**支持。** PaperForge 原生集成 `paperforge-fetch v0.1.7`，可在悬浮球抓取面板或 Hub「补抓缺失 PDF」中跨 **7 个默认源 + 可选 SemanticScholar** 检索下载，并支持交互式 **Chrome 校园网 WebVPN / 出版商解锁**，下载后自动归入 Zotero 集合与 `我的课题`。

</details>

<details>
<summary>3. 必须安装 Better BibTeX 吗？会修改我的 Zotero 数据库吗？</summary>

**不需要，也不会修改。** PaperForge 通过 SQLite 只读在线快照直连 `zotero.sqlite`，完全不依赖 Better BibTeX。

</details>

<details>
<summary>4. 不买任何云端 API Key 可以完整使用吗？</summary>

**可以。** Zotero 同步、PaperForge Hub 与统一 SQLite 课题整理、内置 7+1 开源论文抓取、原生 PDF 精读与无损批注、`native_pdf` 本地离线文本提取、首日即用本地 ONNX 语义检索（`potion-multilingual-128M`）、本地 Ollama 翻译/向量，以及全部 **16 个原生 MCP 工具** 均 100% 免费可用。

</details>

<details>
<summary>5. 以后 PaperForge-ocr 升级了，需要重新花钱跑一遍云端 OCR 吗？</summary>

**不需要。** 原始云端 OCR 真值（Tier-0）永久缓存在 `.paperforge/ocr/<key>/`。算法升级后，本地 `paperforge-ocr-rs` 可零 API 费重建结构树、图表裁剪与 Markdown。

</details>

<details>
<summary>6. 同步上千篇论文会拖慢 Obsidian 启动吗？</summary>

**不会。** SQLite 数据库、向量与 OCR 缓存全部隐藏在 `.paperforge/` 中，Obsidian 索引器会自动忽略；Hub 支持 2,000+ 行虚拟滚动，守护进程毫秒级返回快照。

</details>

---

## 文档导航

| 你想做什么 | 去看 |
| :--- | :--- |
| 文档总索引 | [docs/README.md](docs/README.md) |
| 新手快速上手 | [新手入门指南](docs/getting-started.md) |
| 完整功能手册 | [用户使用手册](docs/user-manual.md) |
| 零 Python 安装入口 | [安装指南](INSTALLATION.md) |
| 查询 Daemon CLI / RPC / 16 个 MCP 工具 | [命令参考](docs/COMMANDS.md) |
| AI Agent 零 Python 接入引导 | [简体中文](docs/ai-agent-setup-guide-zh.md) · [English](docs/ai-agent-setup-guide.md) |
| Zero-Python Rust 架构全景 | [系统架构](docs/ARCHITECTURE.md) |
| `PaperForge-ocr` 纯 Rust 引擎说明 | [PaperForge-ocr 引擎](docs/ocr/paperforge-ocr-engine.md) |
| 跨平台安装与热更新架构 | [安装与热更新架构](docs/INSTALL-AND-UPDATE-ARCHITECTURE.md) |
| 升级与老库迁移 | [升级与更新指南](docs/update-upgrade.md) |
| 遇到问题排查 | [故障排除](docs/troubleshooting.md) |
| 版本更新日志 | [更新日志](CHANGELOG.md) |
| 开发交接与决策日志 | [docs/HANDOFF.md](docs/HANDOFF.md) |
| 活 RFC 与跨切面契约 | [docs/rfcs/README.md](docs/rfcs/README.md) |
| 贡献与发版 SOP | [CONTRIBUTING.md](CONTRIBUTING.md) |
| AI Agent 协作契约 | [AGENTS.md](AGENTS.md) |

---

## 协议与致谢

- **开源协议**：PaperForge 主体基于 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)（仅限非商业使用）；5 个独立 Rust 伴生仓库（`PaperForge-ocr`、`PaperForge-trans`、`paperforge-fetch`、`PaperForge-embed`、`PaperForge-sdk`）均基于 `Apache-2.0` 协议开源。
- **致谢**：基于 [Obsidian](https://obsidian.md)、[Zotero](https://www.zotero.org/)、[PDF.js](https://mozilla.github.io/pdf.js/)、[PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR)、[SQLite](https://www.sqlite.org/) 与 [Model2Vec](https://github.com/MinishLab/model2vec) 构建。
