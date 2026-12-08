<div align="center">

<img src="docs/images/paperforge-banner.png" alt="PaperForge banner" width="100%" />

<h1>PaperForge</h1>

<p><strong>铸知识为器，启洞见之明。</strong> · <em>Forge Knowledge, Empower Insight.</em></p>

<p>
  <a href="https://github.com/LLLin000/PaperForge/releases"><img src="https://img.shields.io/github/v/release/LLLin000/PaperForge?style=for-the-badge&label=PaperForge" alt="PaperForge Release" /></a>
  <a href="https://github.com/LLLin000/PaperForge-ocr"><img src="https://img.shields.io/badge/OCR_Engine-PaperForge--ocr_v0.1.2_(Apache--2.0)-0EA5E9?style=for-the-badge" alt="PaperForge-ocr" /></a>
  <a href="https://python.org"><img src="https://img.shields.io/badge/Python-%3E%3D3.11-3775A9?style=for-the-badge&logo=python&logoColor=white" alt="Python" /></a>
  <a href="https://obsidian.md"><img src="https://img.shields.io/badge/Obsidian-%3E%3D1.11.4-7C3AED?style=for-the-badge&logo=obsidian&logoColor=white" alt="Obsidian Plugin" /></a>
  <a href="https://github.com/LLLin000/PaperForge/releases"><img src="https://img.shields.io/badge/Rust_Daemon-6_Platforms-EA580C?style=for-the-badge&logo=rust&logoColor=white" alt="Rust Daemon" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-CC--BY--NC--SA--4.0-lightgreen?style=for-the-badge" alt="License" /></a>
</p>

<p>
  <strong>简体中文</strong> · <a href="README.md">English</a>
</p>

<p>
  <a href="#概览免费本地核心-vs-可选-byok">概览</a> ·
  <a href="#为什么选择-paperforge">为什么选择</a> ·
  <a href="#伴生引擎生态paperforge--paperforge-ocr">PaperForge-ocr</a> ·
  <a href="#核心功能实机展示4k-原生截图">实机截图</a> ·
  <a href="#系统架构与目录结构">系统架构</a> ·
  <a href="#系统要求与安装">快速开始</a> ·
  <a href="#ai-agent-集成15-个原生-mcp-工具与-skills">MCP 与 Agent</a> ·
  <a href="#安全隐私与可靠性">安全隐私</a> ·
  <a href="#常见问题-faq">FAQ</a> ·
  <a href="#文档导航">文档导航</a>
</p>

<p>
  <strong>PaperForge 是专为科研工作者打造的 Obsidian × Zotero 一体化文献精读与知识沉淀工作台。</strong><br />
  把散落在 Zotero、本地 PDF 阅读器、AI 对话框和零散笔记里的文献资产，统一收拢进一个流畅、可溯源、完全本地优先的 Obsidian 知识库——由 6 平台原生 Rust 守护进程与解耦的 <a href="https://github.com/LLLin000/PaperForge-ocr">PaperForge-ocr</a> 引擎共同驱动。
</p>

</div>

---

## 概览：免费本地核心 vs. 可选 BYOK

PaperForge 坚持**本地优先、开箱即用、核心全免费**。无需任何云端 API 密钥，即可完成 Zotero 同步、PDF 双层批注精读、本地混合语义检索以及 AI Agent MCP 接入；云端能力仅作为**可选的自备密钥（BYOK）增强项**，密钥全部加密保存在操作系统钥匙串中。

| 层级 | 包含能力 | 运行前提 |
| :--- | :--- | :--- |
| **100% 免费离线核心** | • 只读在线快照直连 `zotero.sqlite`（免 Better BibTeX）<br />• 原生 Obsidian `.base` 工作台（按领域、集合、状态、批注数筛选）<br />• 桌面级 PDF 阅读器（真荧光笔叠加、目录与图表页内坐标跳转、人机双层批注）<br />• 内置本地多语言语义检索（`minishlab/potion-multilingual-128M` ONNX + 本地精排 + SQLite FTS5 + `sqlite-vec`）<br />• 本地 Ollama 向量嵌入（`http://127.0.0.1:11434/v1`）<br />• **15 个原生 MCP 工具** + Agent Skills（`/pf-deep`、`/pf-paper`）<br />• 开源期刊影响因子估算（`≈`）与 `.paperforge/trash/` 安全回收站 | Obsidian 桌面端 `>= 1.11.4` + Zotero `6 / 7 / 8` |
| **可选 BYOK 增强** | • **云端版面 OCR**：PaddleOCR API 提供原始识别输入，交由 `PaperForge-ocr` 完成结构化、层级目录与图表裁剪<br />• **云端向量模型**：硅基流动 SiliconFlow、阿里云百炼、智谱 AI、OpenAI 或任意 OpenAI 兼容网关<br />• **精确 JCR 学术指标**：配置 EasyScholar 密钥后将开源估算值（`≈`）升级为精确 JCR 影响因子与分区 | 密钥存入操作系统钥匙串（绝不明文保存） |

---

## 为什么选择 PaperForge？

| 科研痛点 | 传统工作流 | 使用 PaperForge |
| :--- | :--- | :--- |
| **文献筛选与 Zotero 同步** | 折腾 Better BibTeX 导出脚本、担心锁库；按领域或影响因子找高分精读论文全靠翻文件夹 | 只读在线快照直连 `zotero.sqlite` + 原生 `.base` 工作台按领域、IF、批注数与精读状态毫秒级筛选 |
| **PDF 批注与笔记溯源** | 重点全困在 PDF 里，写论文核对一句话要翻 15 页原文 | 原生阅读器支持真荧光笔混合模式、页内目录/图表坐标直达、记忆卡片一键锚定跳回原文 |
| **语义检索与 AI 幻觉** | 记得读过某种方法却忘了关键词；让 AI 总结文献却经常编造页码或参数 | 零 API 费本地 `potion-multilingual-128M` + `sqlite-vec` 混合精排 + 15 个 MCP 工具强制回查 Tier-1 原文坐标 |
| **环境配置与二次解析成本** | 折腾 Python/Conda 半天跑不起来；解析算法升级还要花钱重跑全库 OCR | Rust 守护进程自动部署隔离 `uv` Python 3.12 + 独立 [`PaperForge-ocr`](https://github.com/LLLin000/PaperForge-ocr) 缓存 Tier-0 真值，零费本地升级 |
| **知识库体积与隐私安全** | 上千篇缓存直接进库拖慢 Obsidian 启动；`.env` 明文存放 API Key 易泄露 | 隐藏 `.paperforge/` 避开索引拖慢；密钥入操作系统钥匙串；目录冲突护栏保护原有笔记 |

---

## 伴生引擎生态：`PaperForge` × [`PaperForge-ocr`](https://github.com/LLLin000/PaperForge-ocr)

为了兼顾「完整科研工作台」与「纯粹学术版面解析引擎」的独立演进，项目拆分为两个紧密协同的仓库：

| 仓库 | 开源协议 | 定位与职责 |
| :--- | :--- | :--- |
| **`LLLin000/PaperForge`** *（本仓库，`v2.0.24`）* | `CC BY-NC-SA 4.0` | 完整的 Obsidian × Zotero × Rust 守护进程 × 混合检索 × 15 工具 MCP 科研工作台，负责库同步、界面交互、SQLite/向量索引、钥匙串管理与 Agent 编排。 |
| **[`LLLin000/PaperForge-ocr`](https://github.com/LLLin000/PaperForge-ocr)** *（`v0.1.2`）* | `Apache-2.0` | 独立、零宿主耦合、ML-First 的学术文献 OCR 后处理与结构化引擎。负责 5 层冻结 IR（`L1→L5`）、快速 XY-Cut++ 多栏阅读顺序重排、混合 ONNX+NPZ 角色/对象仲裁与图表归属裁剪，主路径基于纯 Apache-2.0 `pypdfium2`（零 `PyMuPDF` 依赖）。 |

### 两者如何协同工作？

1. **锁文件精确绑定 + 伴随 Wheel 自动分发（用户零手动安装）**
   - [`paperforge/integrations/pfocr/ocr-engine.lock.json`](paperforge/integrations/pfocr/ocr-engine.lock.json) 精确锁定 `paperforge-ocr` 版本（`0.1.2`）、兼容协议（`v2`）、模型束版本（`2026.12.05-v2-depolluted`）、提交 SHA 与 `wheel_sha256`。
   - PaperForge 每次 GitHub Release 都会同时构建并附带 `paperforge-*.whl` 与 `paperforge_ocr-*.whl`，写入同一份 `checksums.txt`。插件一键安装时由托管 `uv` 自动下载、核验 SHA-256 并缓存到本地（小版本升级可 0 字节命中缓存）。
2. **一次云端 OCR，终身零费本地升级（`Tier-0` 真值缓存）**
   - `PaperForge-ocr` 内部严格执行 5 层冻结 IR 管线：`L1 Observation → L2 Evidence → L3 Candidate → L4 Decision → L5 Projection`。
   - 原始云端 OCR 识别结果（`Tier-0`）永久安全缓存于 `.paperforge/ocr/<key>/`。当 `PaperForge-ocr` 升级了多栏排序、罗马数字图注匹配或跨页表格关联算法时，PaperForge 通过位掩码信号指纹自动识别受影响文献，并在本地**零 API 费用增量重建**目录、Markdown 与图表裁剪（支持 `paperforge ocr --structure-only` 或控制中心一键触发）。
3. **宿主薄适配与零风险切换**
   - 宿主侧通过 `paperforge/integrations/pfocr/` 接入 `paperforge_ocr`，并支持环境变量 `PAPERFORGE_OCR_ENGINE=auto|pfocr|legacy`（默认 `auto`）随时秒级切换或回退。

### `PaperForge-ocr v0.1.2` 实测基准

以下数据均在禁用 `PyMuPDF` 的纯 Apache-2.0 `PdfiumBackend` 下测得（**187 篇双轨评测** + **300 篇极端语料压测**）：

| 评测维度 | 实测结果 |
| :--- | :--- |
| **角色分类精度（Role Macro-F1）** | `0.7451`（Raw OCR）→ **`0.9768`**（`+23.17 pt`） |
| **页眉页脚抑制率（Chrome Suppression）** | **`100.00%`**（Blind-100 与 Track B） |
| **正文召回率 / 图内文字泄漏** | 正文召回 **`98.27%`**（坐标轴/子图文字泄漏率 `68.94% → 19.70%`） |
| **完整配图 / 表格配对（SoM）** | 完整配图 `0.0274 → 0.6381`；表格配对 **`0.6341`** |
| **冷启动后处理速度** | P50 **`215.76 ms/页`**（提速 `5.55×`） |
| **缓存热重建速度** | P50 **`106.12 ms/页`**（提速 `11.29×`，命中 L2 `evidence_cache.json`） |
| **内存峰值（Peak RSS）** | **`210.2 MB`**（较旧版 `PyMuPDF` 降低 `42%`） |
| **稳定性与确定性** | 300 篇极端语料 **`0 崩溃`** · **`20/20`** 次重跑字节级完全一致 |

<details>
<summary>单独在自己的项目中使用 PaperForge-ocr（脱离 Obsidian / Zotero）</summary>

如果你只需要在自己的 Python 流水线中做学术 PDF 证据提取、XY-Cut++ 多栏重排与图表裁剪，可以直接使用独立仓库 [`LLLin000/PaperForge-ocr`](https://github.com/LLLin000/PaperForge-ocr)（`Apache-2.0` 协议），它提供独立命令行（`paperforge-ocr doctor --json`、`parse`、`rebuild`、`export`、`schema`），完全不依赖 Obsidian 或 Zotero。

完整 5 层 IR 与宿主适配契约请参见 [`docs/ocr/paperforge-ocr-engine.md`](docs/ocr/paperforge-ocr-engine.md)。

</details>

---

## 核心功能实机展示（4K 原生截图）

### 1. 免 Better BibTeX 直连 `zotero.sqlite` + 原生 Obsidian Base 工作台
- 通过只读在线快照直接同步 Zotero 文献库，不锁库、不改坏原库。
- 所有文献收敛到一套干净的 Obsidian `.base` 工作台：按 **学科领域 / 专题集合 / 影响因子（IF）/ 批注数 / 索引与精读状态** 毫秒级筛选与排序。
- 右侧学科集合侧边栏实时呈现 **「文献总数 → PDF 就绪 → OCR 完成 → 精读完成」** 漏斗进度，批量解析与同步一键直达。

<p align="center">
  <img src="docs/images/showcase-01-workbench.png" alt="PaperForge Base Workbench and Collection Sidebar" width="100%" />
  <br />
  <sub><em>Obsidian 4K 实机截图：</em> 原生 <code>.base</code> 文献工作台（实时领域、影响因子、批注计数与状态标签）与右侧学科集合 OCR 流水线面板。</sub>
</p>

---

### 2. 桌面级 PDF 精读阅读器：双层批注 × 真荧光笔 × 页内坐标直达
- **零重排光标锚点缩放（`25%–400%`）**：`Ctrl + 滚轮` 缩放先以 CSS 变换平滑预览再清晰重绘，零垂直跳屏；`Shift + 滚轮` 横向看宽表，点击缩放比一键复位 `100%`；配合视口受限页面回收机制，百页 PDF 依然轻量流畅。
- **文字在上、色条在下**：基于 `mix-blend-mode: multiply` 的真荧光笔叠加，黑字锐利清晰，支持高亮、下划线、删除线、自由画笔、几何框与便签。
- **页内目录与图表精确落点**：点击 OCR 结构化目录或图表条目时，直接按归一化 `[x0, y0, x1, y1]` 坐标滚屏到对应段落与水平位置，并在页边距处给出不遮挡正文的脉冲提示。
- **人类批注与 AI 证据分层共存**：AI 精读标出的关键参数与局限以柔和虚线底纹落标，点击即可「**采纳为我的批注**」或「**写入研究记忆**」，点击任何记忆卡片也能一秒跳回原文。

<p align="center">
  <img src="docs/images/showcase-02-pdf-reading.png" alt="PaperForge PDF Reader with Hierarchical TOC, Multiply Highlights, and Living Paper Memory" width="100%" />
  <br />
  <sub><em>Obsidian 4K 实机截图：</em> 左侧 OCR 结构化目录、中间文字在上色条在下的 <code>multiply</code> 荧光批注与 AI 证据悬停卡片，以及右侧 6 维活研究记忆。</sub>
</p>

---

### 3. 零 API 费本地混合检索 × 15 个原生 MCP 工具 × 6 维活研究记忆
- **忘掉关键词也能搜到**：内置极速本地多语言向量引擎（`minishlab/potion-multilingual-128M` + 本地重排器），普通电脑 **10 秒级完成全库建向量、零 API 费用**，结合 SQLite FTS5 + `sqlite-vec` 同时检索 **正文段落与图表标题**。
- **关联文献图谱（Related Papers）**：基于本地质心 k-NN、引用共现与元数据亲和度自动发现关联论文并给出桥接证据。
- **读过的每一篇都在复利增长**：自动沉淀并支持行内编辑 **6 维度活研究记忆（Living Paper Memory）**——*文章概览、研究思路与逻辑链、实验技术与关键参数、研究技巧与巧思、硬伤边界与存疑、课题迁移与灵感*。

<p align="center">
  <img src="docs/images/showcase-03-search-memory.png" alt="PaperForge Local Zero-API Hybrid Search and Dark Mode Reading" width="100%" />
  <br />
  <sub><em>Obsidian 4K 实机截图（暗色主题）：</em> 悬浮混合语义检索抽屉在 Dark 模式下毫秒级召回目标论文与摘要片段，与精读界面无缝同屏。</sub>
</p>

---

### 4. 零终端一键部署 × 5 页控制中心 × 存储治理
- **点一下就能用**：原生 Rust 守护进程（`paperforge-daemon`）自动安装便携 `uv`、隔离 Python 3.12 运行时以及 SHA-256 校验过的 `paperforge-ocr` 伴随包，完全不碰系统 Python。
- **OCR 后自动增量建向量**：每完成一篇 OCR 解析，自动按文本单元增量补全语义向量。
- **透明可控的存储治理**：在 5 页控制中心实时查看库索引、页面缓存、版本备份与 `.paperforge/trash/` 占用空间，支持长按确认安全清空。

<p align="center">
  <img src="docs/images/showcase-04-control-center.png" alt="PaperForge 5-Tab Control Center, Zero-Cost OCR Upgrade, and Storage Governance" width="100%" />
  <br />
  <sub><em>Obsidian 4K 实机截图：</em> 5 页控制中心展示实时守护进程状态（972 篇已同步）、952/972 篇 OCR 解析与本地离线 <code>potion-multilingual-128M</code> 向量引擎。</sub>
</p>

---

## 系统要求与安装

| 项目 | 支持范围 |
| :--- | :--- |
| **操作系统** | Windows（`x64`、`ARM64`）、macOS（`Apple Silicon`、`Intel`）、Linux（`x64`、`ARM64`） |
| **Obsidian 桌面端** | `>= 1.11.4`（仅桌面端；依赖原生 Obsidian Bases） |
| **Zotero** | Zotero `6 / 7 / 8`（读取本地 `zotero.sqlite`，无需 Better BibTeX） |
| **Python（仅纯命令行模式）** | `>= 3.11`（Obsidian 一键安装会自动托管隔离的 `uv` Python 3.12） |

### 方式 A — Obsidian 一键快速安装（推荐 · 3 步零命令行）

1. **安装插件**：
   - 在 Obsidian **社区插件市场** 搜索 **PaperForge** 安装并启用；或
   - 使用 **BRAT** 添加仓库 `https://github.com/LLLin000/PaperForge`；或
   - 从 [GitHub Releases](https://github.com/LLLin000/PaperForge/releases) 下载 `main.js`、`manifest.json`、`styles.css` 放入 `<vault>/.obsidian/plugins/paperforge/`。
2. **一键启用引擎**：打开 **设置 → PaperForge → 概览**，点击 **「一键启用引擎并同步文献库」**，选择你的 Zotero 目录（含 `zotero.sqlite`）。PaperForge 会自动下载校验 Rust 守护进程、隔离 Python 运行时与 `paperforge-ocr` 伴随包，同步文献并建立本地语义索引。
3. **开始精读**：打开 `Bases/Literature Hub.base` 筛选目标文献，点击任意条目即可进入「原文 PDF + 层级目录 + 活研究记忆」一体化工作台。

### 方式 B — 独立命令行 / 无头服务器

```bash
pip install "paperforge[vector]"
paperforge setup --modular
paperforge auth set ocr
paperforge sync
paperforge ocr
paperforge status --json
```

### 方式 C — AI Agent 一句话辅助安装

将下面这段话直接发给 Claude Code、Cursor、Codex 或 OpenCode：

```
请按照以下指引帮我安装配置 PaperForge：
https://raw.githubusercontent.com/LLLin000/PaperForge/master/docs/ai-agent-setup-guide-zh.md
```

*（英文指引：[`docs/ai-agent-setup-guide.md`](docs/ai-agent-setup-guide.md)）*

<details>
<summary>支持的向量模型提供方与可选 OCR / JCR 密钥说明</summary>

| 提供方 | 模式 | 说明 |
| :--- | :--- | :--- |
| **本地内置 ONNX** *（默认）* | 离线 · 免费 | `minishlab/potion-multilingual-128M`（256 维）或 `onnx-community/gte-multilingual-base`，自动叠加本地二阶段精排 |
| **本地 Ollama** | 离线 · 免费 | `http://127.0.0.1:11434/v1`（`bge-m3`、`qwen3-embedding`、`nomic-embed-text`） |
| **硅基流动 SiliconFlow** | 云端 · 含免费额度 | `BAAI/bge-m3`、`Qwen/Qwen3-Embedding-8B`、`BAAI/bge-large-zh-v1.5` |
| **阿里云百炼 DashScope** | 云端 · BYOK | `text-embedding-v4`、`text-embedding-v3` |
| **智谱 AI** | 云端 · BYOK | `embedding-3`、`embedding-2` |
| **OpenAI 官方** | 云端 · BYOK | `text-embedding-3-small`、`text-embedding-3-large` |
| **自定义 OpenAI 兼容端点** | BYOK | OneAPI、校内网关或公益中转 |

- **文献解析服务 (OCR，可选)**：在 **设置 → PaperForge → 模块配置 → 文献解析服务 (OCR)** 中填入 PaddleOCR Token。
- **精确 JCR 学术指标（可选）**：在 **模块配置 → 期刊指标** 中填入 EasyScholar 密钥，可将开源估算值（`≈`）升级为精确 JCR 影响因子与分区。

</details>

---

## AI Agent 集成（15 个原生 MCP 工具与 Skills）

一行命令将 **Claude Code、Cursor、Codex、OpenCode、Windsurf、Cline、GitHub Copilot、Augment、Trae** 接入原生 Rust MCP 服务端（`paperforge-daemon --mcp`）：

```bash
paperforge-daemon mcp-install --vault <VAULT_DIR> --platform claude
paperforge-daemon mcp-check --vault <VAULT_DIR> --platform claude --probe-mcp
paperforge-daemon skill-sync-all
```

在 Agent 对话中直接输入：
- `/pf-deep <zotero_key>`：执行 Keshav 三遍精读，将可验证的 AI 证据高亮写回 PDF 原文精确坐标，并演化 6 维活研究记忆。
- `/pf-paper <zotero_key>`：基于 `[p.N·anchor_id]` 与裁切原图的可溯源交互问答。
- `/pf-sync`、`/pf-ocr`、`/pf-status`：触发增量同步、OCR 解析或查看管线健康状态。

### 防幻觉设计：三层信息权威划分

为避免历史 AI 结论漂移或污染新判断，PaperForge 在 MCP 层强制执行三层权威隔离：
1. **Tier 1（原文与原图，最高权威）**：`[p.N·anchor_id]` 规范全文、结构树、图表清单与原图 PNG 截图（`paperforge_read_paper`、`paperforge_view_pdf`）。
2. **Tier 2（用户意图）**：你在 PDF 上亲手划的高亮、便签与问题。
3. **Tier 3（二手折叠参考）**：历史 `living_memory`、旧 AI 批注与 `reading_log`——在 `paperforge_paper_board` 中默认仅返回折叠指针，需回查对比时才由 `paperforge_pull` 按 ID 懒加载。

<details>
<summary>完整参考：15 个原生 MCP 工具清单</summary>

| 分类 | 工具名称 | 职责 |
| :--- | :--- | :--- |
| **会话与发现** | `paperforge_brief` | 快速会话交接：返回库路径、运行时健康度、活跃作业、统计信息、能力边界与可执行提示 |
| | `paperforge_search` | 基于标题、摘要、作者、期刊、领域与集合的 FTS5 元数据检索 |
| | `paperforge_library_query` | 支持过滤与分页的 SQLite SSOT 文献库快照（对应 Base 视图） |
| | `paperforge_related` | 基于本地质心 k-NN、引用提及与元数据亲和度发现关联文献与桥接证据 |
| **状态板与原文** | `paperforge_paper_board` | 单篇文献黑板，强制隔离 Tier 1 / Tier 2 / Tier 3 信息权威 |
| | `paperforge_pull` | 按 ID 懒加载折叠的记忆维度、批注、阅读日志或结构对象 |
| | `paperforge_paper_context` | 读取单篇完整上下文包（兼容回退路径） |
| | `paperforge_read_paper` | 按页码区间或章节读取 `[p.N·anchor_id]` 原文（未跑 OCR 时自动回退原生 PDF） |
| | `paperforge_view_pdf` | 查看裁切好的图表原图或按需渲染指定 PDF 页面高清 PNG |
| | `paperforge_retrieve` | 跨正文单元与 `sqlite-vec` 向量的全文证据检索（`deep=true` 强制走 BM25） |
| **批注与记忆** | `paperforge_annotate_batch` | 支持 `dry_run` + `strict` 坐标预校验与原子提交 AI PDF 批注 / Mermaid / SVG 视觉卡片 |
| | `paperforge_annotations` | 列出人/机双层批注、将 AI 标注采纳为个人高亮、按视角清理或删除 |
| | `paperforge_memory_refine` | 演化 6 维活研究记忆卡片中的任意维度 |
| | `paperforge_log_write` | 无转义风险写入 `reading_log`、`project_log` 或可复用 `methodology` 卡片 |
| **作业控制** | `paperforge_job` | 查询或触发 `status`、`index`（二阶段确认）、`ocr`、`embed`、`sync`、`reconcile` 或 `cancel` |

</details>

---

## 系统架构与目录结构

### 三层协同架构

| 组件 | 产物形态 | 核心职责 | 所在位置 |
| :--- | :--- | :--- | :--- |
| **Obsidian Plugin** | `main.js` + `manifest.json` + `styles.css` | Thin-Client 界面：原生 Base 工作台、PDF 双层阅读器、伴读面板、5 页控制中心 | `<vault>/.obsidian/plugins/paperforge/` |
| **Native Rust Daemon** | `paperforge-daemon`（6 平台原生二进制） | 零 Python 快路径（`base-snapshot`、`search`、`paper-board`、`config`）、15 工具 `--mcp` 服务端、作业监督与自愈 | `~/.paperforge/bin/` |
| **Managed Python Core + OCR** | `paperforge` + `paperforge-ocr`（`uv` Python 3.12） | `zotero.sqlite` 只读同步、`PaperForge-ocr` V3 结构化与图表提取、SQLite FTS5 + `sqlite-vec` 混合检索 | `~/.paperforge/runtime/` |

### Vault 与本地运行时目录布局

```
<ObsidianVault>/
├── Bases/                         # 原生 Obsidian .base 视图（Literature Hub.base）
├── Resources/
│   └── Literature/                # Markdown 文献笔记与活研究记忆卡片
└── .paperforge/                   # 隐藏目录，不参与 Obsidian 文件索引（零启动拖慢）
    ├── paperforge.db              # SQLite SSOT + FTS5 + sqlite-vec 向量库
    ├── ocr/<key>/                 # Tier-0 原始 OCR 真值、L2 缓存、规范全文与裁切图表
    └── trash/                     # 安全软删除与版本回滚恢复区

~/.paperforge/                     # 跨库共享本地运行时
├── bin/                           # 经 SHA-256 校验的 paperforge-daemon + .daemon-meta.json
├── runtime/                       # 隔离 uv + Python 3.12 + paperforge + paperforge-ocr
└── models/                        # 本地 ONNX 模型（potion-multilingual-128M + 重排器）
```

> **目录冲突自动保护**：如果你的库根目录已经存在个人笔记的 `Bases/` 或 `Resources/` 文件夹，PaperForge 会自动将产物隔离写入 `PaperForge/Bases/` 与 `PaperForge/Resources/`，绝不覆盖已有文件。

```mermaid
flowchart TB
    UI["Obsidian 插件 (Thin-Client 界面: Base 工作台, 双层 PDF 阅读器, 伴读面板, 控制中心)"]
    Daemon["原生 Rust 守护进程 (paperforge-daemon: 6 平台二进制, 快路径查询, 后台任务监督)"]
    Core["uv 托管 Python 3.12 核心 (paperforge: Zotero 同步, 混合检索, 活研究记忆)"]
    OCR["伴生引擎 PaperForge-ocr v0.1.2 (5 层冻结 IR, XY-Cut++, ONNX+NPZ 仲裁, PdfiumBackend)"]
    Agents["AI Agent 客户端 (Claude Code, Cursor, Codex, OpenCode, Windsurf) 通过 15 个 MCP 工具"]
    Zotero["Zotero 数据目录 (zotero.sqlite 只读快照 + PDF 原文)"]
    Vault["库内隐藏存储 (.paperforge/: SQLite FTS5, sqlite-vec, Tier-0 OCR 缓存, 回收站)"]
    Keyring["操作系统钥匙串 (可选 BYOK: PaddleOCR, EasyScholar, 云端向量密钥)"]

    UI <--> Daemon
    Agents <--> Daemon
    Daemon <--> Core
    Core <--> OCR
    Core --> Zotero
    Daemon <--> Vault
    Core <--> Vault
    Core --> Keyring
```

---

## 安全、隐私与可靠性

- **只读访问 Zotero**：通过 SQLite 在线备份快照同步，绝不以写入模式打开 `zotero.sqlite`，杜绝锁库或坏库风险。
- **操作系统钥匙串托管密钥**：OCR、Embedding 与 JCR 密钥全部写入 Windows 凭据管理器、macOS 钥匙串或 Linux Secret Service，绝不明文落盘。
- **SHA-256 校验分发**：`paperforge-daemon`、`paperforge` 与 `paperforge-ocr` 均通过 `checksums.txt` 严格校验后运行，并针对 Windows 误拦截提供诊断提示。
- **可恢复与非破坏性设计**：删除与回滚统一进入 `.paperforge/trash/`；遇到同名 `Bases/` 或 `Resources/` 时自动切换至隔离目录。

---

## 常见问题（FAQ）

<details>
<summary>1. PaperForge 和 PaperForge-ocr 是什么关系？使用前需要单独安装 PaperForge-ocr 吗？</summary>

**不需要单独安装。** [`PaperForge-ocr`](https://github.com/LLLin000/PaperForge-ocr)（`Apache-2.0`）是从 PaperForge 抽离出来的独立 ML-First 学术 OCR 结构化、多栏重排与图表归属引擎。每次 PaperForge 发版都会把对应的 `paperforge_ocr-*.whl` 作为经 SHA-256 校验的伴随包一起打包，一键安装时会自动部署到 `~/.paperforge/runtime/`。只有当你想在脱离 Obsidian / Zotero 的独立 Python 项目里调用它的 PDF/OCR 解析器时，才需要单独访问 `PaperForge-ocr`。

</details>

<details>
<summary>2. 必须安装 Better BibTeX 吗？会修改我的 Zotero 数据库吗？</summary>

不需要 Better BibTeX，也不会修改你的 Zotero 数据库。PaperForge 仅通过 SQLite 只读在线快照读取 `zotero.sqlite`。

</details>

<details>
<summary>3. 不花钱买任何云端 API Key 可以完整使用吗？</summary>

可以。Zotero 同步、`.base` 文献台、原生 PDF 阅读与荧光批注、本地混合语义检索（`potion-multilingual-128M` + `sqlite-vec`）、本地 Ollama 以及全部 15 个 MCP 工具均 100% 免费离线可用。只有开启云端版面 OCR（PaddleOCR）、云端向量模型或精确 EasyScholar JCR 指标时才需要对应密钥。

</details>

<details>
<summary>4. 同步上千篇论文会拖慢 Obsidian 启动吗？</summary>

不会。SQLite 数据库、向量索引与 OCR 缓存全部保存在隐藏的 `.paperforge/` 目录中，Obsidian 文件索引器会自动跳过；`.base` 视图通过 Rust 守护进程毫秒级读取预计算快照。

</details>

<details>
<summary>5. 以后 PaperForge-ocr 升级了，难道要重新花钱跑一遍云端 OCR 吗？</summary>

不需要。原始云端 OCR 真值（Tier-0）永久缓存在本地 `.paperforge/ocr/<key>/`。算法升级后，PaperForge 会自动识别受影响篇目并在本地零 API 费用重建结构树、图表匹配与 Markdown。

</details>

<details>
<summary>6. 可以脱离 Obsidian 只用命令行或 MCP 吗？</summary>

可以。通过 `pip install "paperforge[vector]"` 安装后，即可在 Windows / macOS / Linux 上无头运行 `paperforge` CLI 或 `paperforge-daemon --mcp`。

</details>

---

## 文档导航

| 你想做什么 | 去看 |
| :--- | :--- |
| 快速上手教程 | [使用教程](docs/getting-started.md) |
| 完整使用手册 | [使用手册](docs/user-manual.md) |
| 查询 CLI / Daemon / MCP 命令 | [命令参考](docs/COMMANDS.md) |
| 独立命令行 / 无头安装说明 | [安装指南](INSTALLATION.md) |
| `PaperForge-ocr` 5 层 IR 与伴随打包原理 | [PaperForge-ocr 独立引擎说明](docs/ocr/paperforge-ocr-engine.md) |
| 安装与升级架构蓝图 | [架构蓝图](docs/INSTALL-AND-UPDATE-ARCHITECTURE.md) |
| 升级与迁移指南 | [升级与迁移](docs/update-upgrade.md) |
| 遇到问题了 | [故障排除](docs/troubleshooting.md) |
| 版本更新日志 | [更新日志](CHANGELOG.md) |
| AI Agent 协作契约 | [AGENTS.md](AGENTS.md) |

---

## 协议与致谢

- **开源协议**：PaperForge 主体基于 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)（仅限非商业使用）；独立伴生 OCR 引擎 [`PaperForge-ocr`](https://github.com/LLLin000/PaperForge-ocr) 基于 `Apache-2.0` 协议开源。
- **致谢**：基于 [Obsidian](https://obsidian.md)、[Zotero](https://www.zotero.org/)、[PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR)、[pypdfium2](https://github.com/pypdfium2-team/pypdfium2)、[sqlite-vec](https://github.com/asg017/sqlite-vec) 与 [Model2Vec](https://github.com/MinishLab/model2vec) 构建。
