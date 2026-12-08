# PaperForge 使用教程

> 面向终端用户。如果你刚安装完 PaperForge，从这里开始。

---

## 功能边界：免费基础功能 vs 按需配置科研计算服务（BYOK）

PaperForge **本身不收取任何费用**；是否启用文献索引与语义检索完全按需选择：

| 能力 | 仅免费基础模式（零 API Key） | 配置云端 OCR / 外部科研服务（BYOK） |
| :--- | :---: | :---: |
| Zotero 只读同步与分类筛选 | ✓ | ✓ |
| 内置 PDF 阅读器与无损侧车批注 | ✓ | ✓ |
| 文献主笔记（`.md`）与元数据检索 | ✓ | ✓ |
| 本地语义检索（`potion-multilingual-128M` + 本地重排器） | ✓（内置零 API 费） | ✓（可选切换云端 / Ollama） |
| 文献结构化索引（章节树与图表资产） | — | ✓（需 **文献解析服务 OCR**） |

---

## 1. 引导式配置与连接 Zotero（零 Python 前置、无需 Better BibTeX）

> [!NOTE]
> 新手科研用户全程无需打开终端、无需提前安装 Python，也**不再强制安装 Better BibTeX 插件**：内置 Rust 守护进程（`paperforge-daemon`）会自动经由 `uv` 拉取完全隔离的托管运行时（`~/.paperforge/runtime/`），并以只读 SQLite Online Backup 快照直连 Zotero 的 `zotero.sqlite` 数据库读取文献、PDF 路径与分类树。

1. 在 Obsidian 社区插件市场（或 BRAT）安装并启用 **PaperForge** 后，打开「设置 → PaperForge」即可按 **「一屏极速开启」** 或右上角切换到 **「四步分步引导」** 完成初始化：
   - **第 1 步（了解 PaperForge & 计算引擎）**：明晰免费基础功能与 BYOK 计算服务边界；点击主按钮后在后台静默安装隔离 Python 运行时并拉起 Rust 侧车。
   - **第 2 步（连接 Zotero 文献库）**：自动定位 `Zotero/zotero.sqlite` 与文献集合，支持**按分类文件夹范围勾选**（大库保护不盲目全选）。如果你的 Obsidian 库根目录下**已经存在非空个人 `Literature` / `Resources` / `Bases` 文件夹**，PaperForge 会自动将自身目录隔离到 `PaperForge/Literature` 等路径；支持右侧实时预览 **选项 A（按 Zotero 顶级分类建子文件夹，推荐）** 或 **选项 B（全库平铺，依靠单一 Base 总表筛选）**。
   - **第 3 步（科研计算服务 · 按需配置，可直接跳过）**：集中配置 **文献解析服务 (OCR)**（如 PaddleOCR）与 **语义检索服务 (Embedding)**（默认内置零 API 费本地离线 `potion-multilingual-128M` 模型，亦可选硅基流动、百炼、智谱、OpenAI、本地 Ollama 等服务；内置 `sqlite-vec`，无需 ChromaDB）。留空跳过完全不影响 Zotero 同步与 PDF 批注。
   - **第 4 步（完成与首次索引体验）**：完成基础同步后，推荐先在文献总表勾选 **1–3 篇论文点击「建立索引」** 体验结构化目录、图表跳转与全文检索，确认效果后再决定是否批量建立索引。
2. 首次同步完成后，设置页顶部的 **10 态确定性决策树（Control Center）** 会自动转为「一切就绪」状态，老用户迁移旧版 Vault 也会在主卡片呈现 `<3s` 一键无损升级入口。

![PaperForge 控制中心概览](images/showcase-04-control-center.png)

> [!TIP]
> 隐藏引擎缓存、OCR 中间文件与内部 `fulltext.md` 默认收归 `.paperforge/`，避免拖慢 Obsidian 索引。若仍习惯使用传统 **Better BibTeX JSON** 工作流，可在设置「模块配置 → 文献库」中切换数据源模式。

---

## 2. 在五页设置中心管理服务、存储与外观

`v2.0.22+` 将设置界面升级为五个清爽分页：

- **概览（Overview）**：顶部保留 1 张确定性决策树主卡与 1 个最优先主按钮，下方「核心基础」列出计算引擎与 Zotero 文献库，「科研计算服务与扩展」列出 **文献解析服务 (OCR)**、**语义检索服务 (Embedding，展示当前本地模型如 `potion-multilingual-128M`)** 与 **AI Agent 技能**。
- **模块配置（Modules）**：分模块配置 Zotero 路径、OCR API Key（写入操作系统 Keyring，不存明文 `.env`）、Embedding 本地模型下载/切换与云端预设、以及 Agent MCP 一键接入。
- **存储空间（Storage）**：统一管理 `.paperforge/` 索引缓存、空间整理、安全回收站（`.paperforge/trash/`）与迁移回滚。
- **外观（Appearance）**：在 **跟随 Obsidian 主题** 与 **AsterLab 原色** 间切换，调节信息密度，按需开启液态玻璃半透明或减弱动画。
- **帮助（Help）**：内置更新说明、文档入口与开发者 UI Gallery。

---

## 3. 在单一 `.base` 工作台高效筛选与同步

> 安装完成后，正式文献笔记保存在你的文献根目录（默认为 `Resources/Literature/<专题>/`；检测到同名用户目录时自动隔离为 `PaperForge/Resources/Literature/<专题>/`）。

![单一 Base 工作台与学科集合侧栏](images/showcase-01-workbench.png)

打开 `Bases/` 下的单一 **「文献库」总表**（`Literature Hub.base`），表头固定提供**持久化多维筛选条**（标题/作者/期刊过滤、专题与子分类筛选、状态胶囊），最左侧支持复选框与 `Shift` 连选并浮现批量操作栏。日常新增文献后只需点 **Sync Library**（或由后台 Zotero 文件变更门禁自动增量同步）即可秒级更新。

---

## 4. 为论文建立索引（`仅 PDF → 已 OCR → 已索引`）

PaperForge 将单篇论文的 **OCR 版面解析 → 结构化记忆建库 → Embedding 向量构建** 合并为统一的增量动作 **「建立索引（Index）」**，每篇论文采用三阶状态递进：

- **`仅 PDF`**（`pdf_only`）：已从 Zotero 同步元数据与本地 PDF，可免费阅读、高亮批注与元数据检索；
- **`已 OCR`**（`indexed_text_only`）：已完成 OCR 与 `body_units` 结构化建库（未配置 Embedding 时停在此阶，不报错；之后补配 Embedding 并再次点击「建立索引」可**零重复 OCR 成本**直接升级为 `已索引`）；
- **`已索引`**（`indexed`）：已完成结构化章节树、图表裁切与向量索引，可在语义检索与 PDF 左侧结构目录中全量使用。

在 `.base` 工作台勾选 1 篇或多篇论文并点击上下文动作栏 **「建立索引」**（或命令行运行 `paperforge index --key <KEY>`）：

- **严格增量非破坏**：仅处理本次选中的论文（跳过已完成的 OCR），绝不清空或重写其他已索引论文的向量数据；
- OCR 中间产物（原始 Tier-0 块）保存在隐藏目录 `.paperforge/ocr/<key>/`，由独立 `paperforge-ocr` 引擎驱动。未来解析规则升级时，可在本地零 API 费用重建结构（`--structure-only`），并且每次 OCR 完成后**自动增量补全语义向量**；裁切好的图表以 `<key>_figure_*.jpg` / `<key>_table_*.jpg` 写入论文工作区 `assets/` 并在笔记中渲染，内部机器 `fulltext.md` 收归 `.paperforge/ocr/<key>/render/fulltext.md`。

---

## 5. 阅读原版 PDF 并无损批注（Obsidian 内置阅读器）

在 `.base` 表格或 Companion 面板点击 **打开 PDF** / **打开笔记** / **分屏阅读**，即可在 Obsidian 标签页使用内置 **PaperForge PDF Annotator**（基于原生 `loadPdfJs()`）：

![原生级 PDF 精读阅读器与研究记忆](images/showcase-02-pdf-reading.png)

- **原生级缩放与零空白翻页**：采用同步光标锚点缩放（`25%–400%`），`Ctrl + 滚轮` 原位缩放不触发纵向滚动、`Shift + 滚轮` 横向平移查看宽表、点击顶部缩放百分比一键复位 `100%`，并配合视口有界预渲染保障快速滑动不留空白页。
- **文字在上、色条在下**：基于 `mix-blend-mode: multiply` 的真荧光笔叠加，保证黑色正文锐利不发灰；支持划词高亮 / 下划线 / 删除线（`evidence`、`question`、`method`、`quote`）、区域框选截图（自动生成 `assets/<key>_ann_<id>.jpg`）、自由画笔、几何图形、文本框与便签。
- **原生 Rust 结构化目录与图表目录**：左侧栏 `目录` 标签页直连 `paperforge-daemon paper-board`，在有效 `已 OCR` / `已索引` 论文中直接展示结构化章节树、**图表目录（Fig / Tab 一键跳页）** 与 **「重新解析结构」**（`--structure-only`）按钮；`仅 PDF` 或资产陈旧论文则自动回退至 PDF 原生大纲。
- **人机双层协作与原 PDF 零改动**：全部批注保存在 `<workspace>/annotations.jsonl` 并同步至 SQLite，严格不修改原始 PDF 字节；支持过滤 Human vs Agent 批注层、一键 `[✓ 采纳]` AI 批注或写入研究记忆。

---

## 6. 深度精读（`/pf-deep`）

OCR 完成后，把笔记的 `analyze` 改为 `true`（可用 `paperforge deep-reading` 查看待精读队列），在 AI Agent 中输入 `/pf-deep <zotero_key>`：

- Agent 会综合 OCR 结构树、图表资产与你的 PDF 疑问批注执行 Keshav 三阶段精读，并调用 `paperforge deep-finalize <key>` 同步状态到 Dashboard。

---

## 7. 文献问答与 Living Memory（`/pf-paper`）

不强制要求 OCR 即可通过 `/pf-paper <zotero_key>` 进行交互式论文问答；问答或精读沉淀的 **6 维活研究记忆**（`文章概览` 专位 + `idea_logic`、`methods_params`、`research_craft`、`critique_limits`、`my_connection`）会同步展示在右侧 **Companion 面板**并保留修订历史。

---

## 8. 接入 AI Agent 与 MCP Server（Skill Hub）

`paperforge-daemon` 内置 **MCP（Model Context Protocol）服务端** 与跨平台 **Skill Hub**：

1. 在「设置 → 模块配置 → Agent 集成」点击一键配置（或在终端执行）：
   ```bash
   paperforge-daemon mcp-install --vault <VAULT_DIR> --platform claude
   paperforge-daemon mcp-check --vault <VAULT_DIR> --platform claude --probe-mcp
   ```
2. 支持 Claude Code、Cursor、Codex、OpenCode、Windsurf、GitHub Copilot、Cline 等平台；Agent 启动即可调用 `paperforge_brief`、`paperforge_search`、`paperforge_library_query`、`paperforge_paper_board`（原生认知分层黑板）、`paperforge_pull`（按 ID 懒加载）、`paperforge_paper_context`、`paperforge_read_paper`、`paperforge_view_pdf`、`paperforge_retrieve`、`paperforge_related`（语义+引文关联网络与桥接证据）、`paperforge_annotate_batch`、`paperforge_annotations`、`paperforge_memory_refine`、`paperforge_log_write`、`paperforge_job`（含两段式 `dry_run` + `plan_token` 授权门禁）共 **15 个原生 MCP 工具**。
3. 执行 `paperforge-daemon skill-sync-all` 可一键将 `~/.paperforge/skills/paperforge` 同步到所有已登记工作区。

---

## 9. 日常工作流与相关文档

```text
Zotero 添加文献（直接只读快照 zotero.sqlite，免 BBT 插件）
  -> 自动/手动 Sync（免费可用）
  -> 在单一 Base 总表筛选，打开内置 PDF 阅读器无损批注 & 主笔记分屏记录
  -> （按需）勾选 1–N 篇点击「建立索引」（OCR → 结构化记忆 → 自动增量 Embedding）
  -> AI Agent (/pf-deep / /pf-paper / 15 个原生 MCP 工具) 精读与检索
```

- [完整使用手册](user-manual.md) — 全功能详尽指南
- [命令参考](COMMANDS.md) — Python CLI、Rust Daemon 与 MCP 工具速查
- [故障排除](troubleshooting.md) — 常见问题
- [更新指南](update-upgrade.md) — 如何升级 PaperForge
