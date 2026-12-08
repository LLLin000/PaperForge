# PaperForge 使用手册

> 适用版本：`2.0.23+`（Obsidian Thin-Client + 原生 Rust 守护侧车 + 托管 Python 引擎 + 独立 `paperforge-ocr`）

---

## 一、PaperForge 是什么

PaperForge 将 Zotero 文献库与 Obsidian 工作区深度整合，采用**三层协同架构**，坚持**软件本身不收费、BYOK（按需自带计算密钥）**的清晰产品边界：

1. **Obsidian 插件（Thin-Client）**：提供单一 `.base` 文献工作台、伴读 Companion 面板、内置无损 PDF 批注器（含原生 Rust 结构化目录与图表目录）、OCR 排错工作台、Quick Switcher 与五页控制中心。
2. **原生 Rust 守护进程（`paperforge-daemon`）**：驻留 `~/.paperforge/bin/`（`< 6–15 MB` 内存），承担零 Python 快路径（Base 快照、FTS5 搜索、`paper-board` / `pull` 认知分层接口、Zotero 检测、配置校验）、`--mcp` 服务器（**15 个原生工具**）、后台任务监督（含 OCR 完成后自动触发增量向量构建）以及零前置运行时引导。
3. **托管 Python 核心（`paperforge` + `paperforge-ocr`）**：通过 `uv` 自动部署到完全隔离的 `~/.paperforge/runtime/`，负责 Zotero 同步、独立可热升级的 V3 OCR 版面解析与图表裁切、本地离线 `potion-multilingual-128M` / ONNX 重排与 `sqlite-vec` 增量索引，以及 Living Memory Card 持久化。

> 免费基础能力（Zotero 只读同步、内置 PDF 阅读与批注、文献 `.md` 主笔记、FTS5 元数据检索以及内置本地 `potion-multilingual-128M` 语义检索）无需任何 API Key；仅在使用云端版面解析（**文献解析服务 OCR**）或切换外部向量 API 时，才需按需配置第三方服务密钥。

---

## 二、安装与初始化（零 Python 前置、免 Better BibTeX）

### 2.1 前置条件

- **Obsidian 桌面版**（`minAppVersion: 1.11.4`）
- **Zotero 7 / 8**（直接只读读取 `zotero.sqlite`，**不再强制安装 Better BibTeX**）
- **无需预装 Python**：插件与 `paperforge-daemon` 自动拉取便携 `uv` 与托管 Python 3.12（如有本机 Python 3.11+ 亦可作为命令行宿主）
- **科研计算服务密钥（按需可选 BYOK）**：**文献解析服务 (OCR)**（如 PaddleOCR API Key）与 **语义检索服务 (Embedding)**（硅基流动、百炼、智谱、OpenAI 等云端 API Key 或本地 Ollama）仅在执行全文索引时使用；跳过配置完全不影响文献同步与 PDF 批注。所有密钥写入操作系统 Keyring（不存明文 `.env`）。

### 2.2 一屏极速开启与四步引导（Onboarding）

1. 在 Obsidian 社区插件市场、BRAT（`LLLin000/PaperForge`）或 [GitHub Releases](https://github.com/LLLin000/PaperForge/releases) 安装并启用 PaperForge。
2. 打开 **设置 → PaperForge**，默认进入 **「一屏极速开启」**（右上角可随时切换 **「四步分步详情模式」**：① 了解 PaperForge → ② 连接文献库 → ③ 科研计算服务 → ④ 完成与首次索引）：
   - **第 1 步（了解边界与计算引擎）**：展示「免费基础能力 vs 按需配置科研计算服务」对照与 BYOK 计费说明，自动下载校验 `paperforge-daemon` 与托管运行时（`~/.paperforge/runtime/`）。
   - **第 2 步（直连 Zotero、分类勾选与目录预览）**：自动探测 `zotero.sqlite` 与文献集合，支持按 Zotero 文件夹勾选导入范围；若检测到库根目录已有非空个人 `Literature` / `Resources` / `Bases` 文件夹，自动隔离到 `PaperForge/` 前缀下。右侧实时预览 **选项 A（按 Zotero 顶级分类建子文件夹，推荐）** 与 **选项 B（全库平铺，依靠 Base 筛选条定位）**。
   - **第 3 步（科研计算服务 · 按需可选，可跳过）**：收拢 **文献解析服务 (OCR)**、**语义检索服务 (Embedding)**（含 6 大预设、模型下拉与联网拉取、Ollama 本机探测）及 EasyScholar，明示「按服务商实际用量计费 · 仅上传你主动选中索引的论文」，跳过不阻塞后续流程。
   - **第 4 步（完成与首次索引建议）**：点击主按钮完成首次同步，并推荐在 `.base` 总表先勾选 **1–3 篇论文点击「建立索引」** 体验完整结构化成果。

> 若需要纯终端/无头初始化，可执行：
> ```bash
> pip install "paperforge[vector]"
> paperforge setup --modular
> paperforge auth set ocr
> ```

### 2.3 五页控制中心与 10 态决策树

- **概览（Overview）**：顶部由 **10 态确定性决策树（Control Center）** 驱动，任何时刻仅呈现 1 张主卡片与 1 个最优先动作（如引擎热更新中、安全软件隔离提示、旧版 Vault `<3s` Fast Cutover 升级、连接 Zotero、同步受阻重试、一切就绪），下方分设「核心基础（计算引擎、Zotero 文献库）」与「科研计算服务与扩展（文献解析服务 OCR、语义检索服务 Embedding 含当前本地模型名、AI Agent 技能）」。
- **模块配置（Modules）**：分模块管理 Zotero 路径与导入范围、OCR / Embedding（本地 `potion-multilingual-128M` / `gte-multilingual-base-int8` 下载切换与云端预设）参数、以及 Agent MCP 一键配置。
- **存储空间（Storage）**：独立顶层存储治理面板，统一管理 `.paperforge/` 索引/视图缓存重建、空间整理、安全回收站（`.paperforge/trash/` 长按确认清空）与升级回滚维护。
- **外观（Appearance）**：切换 **跟随 Obsidian 主题** 与 **AsterLab 原色**、排版密度，并按需开关液态玻璃模糊（默认关闭以零 GPU 占用运行）或减弱动画。
- **帮助（Help）**：查看版本更新说明、使用手册链接与 UI Gallery。

---

## 三、单一 `.base` 工作台与伴读 Companion

### 3.1 单一「文献库」Base 工作台（`Literature Hub.base`）

2.0.x 将旧版多面板 Base 收敛为 `Bases/` 下的单一 **「文献库」总表**：

- **持久化多维筛选条**：支持标题/作者/期刊即时过滤、专题与子分类级联筛选、处理状态胶囊与影响因子筛选。
- **高性能分块渲染与统一索引操作**：固定比例 `<colgroup>` 列宽 + 80 行分块流式渲染 + `content-visibility` 隔离；状态采用 `仅 PDF` → `已 OCR` → `已索引` 三阶派生词表（叠加 `索引中`、`待修复`、`无 PDF` 与可选 `已精读`）；勾选左侧复选框（支持 `Shift` 连选）会在表头浮现上下文操作栏——单选提供 **打开笔记 / 打开 PDF**，主强调动作为 **「建立索引」**（`index.run`）。
- **用户可编辑 frontmatter 字段**：`do_ocr`、`analyze`、`ocr_redo`、`tags`（`tags` 与用户自定义 YAML 键在 sync 时永久保留）。

### 3.2 伴读 Companion 面板（极简三态上下文）

通过左侧栏按钮或命令面板打开 **Companion 面板**，根据当前活动标签页自动切换，遵循克制信息密度与免费用户的零误报原则：

- **Global 模式**：全库文献总数与 **三阶索引覆盖条**（`已索引` / `已 OCR` / `仅 PDF`）、极简系统状态行（未配置 OCR / Embedding 时以温和灰点显示 `未配置（按需）`，不再亮红灯误报）；Companion 仅在真正打开时挂载事件监听并在关闭时完整清理。
- **Collection 模式**：展示当前学科集合的「文献总数 → PDF 就绪 → OCR 完成 → 精读完成」KPI 进度分布、OCR 流水线状态与一键运行/同步按钮。
- **Paper 模式**：
  - 顶部呈现 **单枚派生索引状态徽章**（及可选 `已精读`）、快捷按钮 **打开 PDF** / **打开笔记** / **分屏阅读**，以及 `补全向量` CTA（针对 `已 OCR` 论文零重复 OCR 费直升 `已索引`）；
  - **AI Agent 精读入口**：保留一键复制 `/pf-deep <ZOTERO_KEY>` 命令与状态提示；
  - **Living Paper Memory Card（6 维度）**：包含独立 **文章概览（Overview）** 专位与 5 维结构化认知卡片（`idea_logic`、`methods_params`、`research_craft`、`critique_limits`、`my_connection`），支持行内编辑并保留版本历史；
  - **研究记录（Research Record）**：支持保存带引用原文、用途与 PDF 物理页码锚点的 JSONL 证据记录，支持精确字面检索与追加修正。

---

## 四、无损 PDF 批注阅读器（PaperForge PDF Annotator）

在 Base 表格或 Companion 点击 **打开 PDF**，即在 Obsidian 内打开原生 `loadPdfJs()` 渲染的阅读器：

- **原生桌面级缩放与视口预渲染**：采用同步光标锚点缩放（`25%–400%`），`Ctrl + 滚轮` 原位缩放不触发纵向滚动、`Shift + 滚轮` 横向看宽表、点击顶部缩放比例一键复位 `100%`；画布采用有界视口队列渲染，快速翻页不留空白页。
- **文字在上、色条在下**：基于 `mix-blend-mode: multiply` 的真荧光笔叠加，黑字锐利清晰不发灰；双层工具条支持划词高亮 / 下划线 / 删除线、科研意图标签（`evidence`、`question`、`method`、`quote`）、区域框选截图（保存为工作区 `assets/<KEY>_ann_<id>.jpg`）、自由画笔、几何形状、文本框与便签。
- **原生 Rust `paper-board` 结构化目录与图表目录**：左侧检查器栏 `目录` 标签页优先调用原生 Rust `paperforge-daemon paper-board` 读取有效 `structure_tree`、**图表目录（`Fig` / `Tab` 一键跳页）**，并在目录顶栏提供 **「重新解析结构」**（`--structure-only` 零费本地重建）按钮；尚未索引或目录陈旧时自动回退到 PDF 原生大纲。
- **零侵入侧车存储**：全部批注保存在 `<workspace>/annotations.jsonl` 并同步至 SQLite `paper_annotations` 表，**严格不修改原始 PDF 文件字节**，并记录 `pdf_sha256` 溯源校验（源文件变动时顶部提示 `Source PDF modified`）。
- **人机双层协作**：支持切换 `all / user / agent` 图层视图；AI 生成的批注支持一键 **采纳（Adopt）** 或 **晋升（Promote）** 为 `reading-log` 证据卡，并在执行 `/pf-deep` 时自动喂给 Agent 优先解答你的疑问。

---

## 五、文献索引（Index）与深度检索（`仅 PDF → 已 OCR → 已索引`）

PaperForge 2.0.x 已全面移除 ChromaDB 与本地 `sentence-transformers` 依赖，所有结构化索引、全文搜索与向量检索均统一收敛于单文件 `.paperforge/indexes/paperforge.db`，并将单篇流水线整合为统一入口 **「建立索引（Index）」**：

### 5.1 统一增量索引流水线（`paperforge index` / `index.run`）

1. 在 `.base` 工作台或 Companion 单篇面板点击 **「建立索引」**（命令行：`paperforge index --key <KEY>` 或 `paperforge index --all`）：
   - **OCR 阶段**：由独立可热升级的 `paperforge-ocr` 引擎驱动；若论文尚未完成 OCR，先调用已配置的文献解析服务生成 `.paperforge/ocr/<KEY>/` 原始块、结构树与工作区 `assets/<KEY>_figure_*.jpg` / `<KEY>_table_*.jpg` 图表资产；**已完成 OCR 的论文自动跳过远程 OCR**，不重复产生费用；
   - **Memory 阶段**：增量写入 `body_units` 与结构化索引（严格 scoped upsert，绝不覆盖或清空其他论文数据）；
   - **Embedding 阶段**：本地 `potion-multilingual-128M` 模型开箱即用（亦可选云端或 Ollama），且 OCR / 重建完成后守护进程会自动触发增量向量构建，将状态推进至 `已索引`；若显式关闭向量，则平滑停留在 `已 OCR` 且支持后续一键 `补全向量`。
2. **授权与计划完整性边界**：在命令行（`paperforge index --confirm --plan-token <TOK>`）与 MCP Host 触发含远端上传的索引任务前，必须先通过 `--dry-run` 预检并绑定 `plan_token`（约束目标 PDF 指纹、内容版本及 Provider/模型配置）；交互式用户同意分别由 Obsidian 确认弹窗、CLI 显式参数及 MCP Host 确认机制保障。
3. **零成本离线重建**：OCR 渲染/分块规则升级或本地派生 JSONL 损坏且原始 OCR 产物完好时，`index.run` 与 `paperforge ocr rebuild --structure-only` 会自动优先执行本地零费用重建（0 远程 OCR 计费），并通过 `paperforge versions` 支持历史版本预览与安全切回。

### 5.2 SQLite + FTS5 + `sqlite-vec` 混合检索

- **结构化记忆与 FTS5（默认内置、零配置）**：存储 `papers`、`assets`、`aliases`、`paper_annotations`、`paper_memory_cards`、`body_units` 与 FTS5 全文索引；Zotero 未变动时同步门禁通过 `stat()` 零开销跳过重复重建。
- **向量语义检索（开箱即用、`sqlite-vec` `vec0`）**：默认内置零 API 费本地离线 `potion-multilingual-128M`（Model2Vec 256 维）与可选 ONNX 重排器（`bge-reranker-v2-m3-int8`）及高精度 `gte-multilingual-base-int8`；也可在设置「科研计算服务 → 语义检索服务」切换硅基流动/百炼/智谱/OpenAI/本地 Ollama 等预设：
  ```bash
  paperforge embed-model status --json
  paperforge embed-model install --json
  paperforge embed build --resume --json
  ```
- **RRF 混合检索与关联网络**：`paperforge retrieve "<query>" --deep --json` 执行 BM25 + `vec_body` + `vec_objects` 全并集 RRF 融合排序；`paperforge related <KEY> --json` 发现跨文献语义质心、库内引文与桥接证据。

---

## 六、与 AI Agent 协作（15 个原生 MCP 工具 + Skill Hub）

### 6.1 MCP 原生接入与高速 Cognitive Blackboard（推荐）

`paperforge-daemon --mcp --vault <VAULT_DIR>` 直接为 Claude Code、Cursor、Codex、OpenCode 等客户端提供 **15 个原生工具**，其中核心读写采用「轻量黑板看门 + 按需懒加载」架构（972 篇实测 Vault 上 `paper-board` warm p50 ≈9 ms、`pull` warm p50 ≈7 ms）以大幅节省上下文开销：

- **黑板与懒加载**：`paperforge_paper_board`（返回三层分离结构树/图表清单/用户高亮/AI 历史指针）、`paperforge_pull`（按 ID 拉取全文或指定 facet/annotation/object）、`paperforge_read_paper`、`paperforge_view_pdf`；
- **全局检索与关联网络**：`paperforge_brief`、`paperforge_search`、`paperforge_library_query`、`paperforge_retrieve`、`paperforge_related`（语义质心+引文+元数据关联网络与 `bridge_evidence`）、`paperforge_paper_context`；
- **批注、记忆与任务控制**：`paperforge_annotate_batch`、`paperforge_annotations`、`paperforge_memory_refine`、`paperforge_log_write`、`paperforge_job`。

```bash
paperforge-daemon agent-onboarding --vault <VAULT_DIR> --lang zh
paperforge-daemon mcp-install --vault <VAULT_DIR> --platform claude
paperforge-daemon mcp-check --vault <VAULT_DIR> --platform claude --probe-mcp
```

### 6.2 Skill 触发工作流与 Skill Hub

| 触发词 | 做什么 | 说明 |
| :--- | :--- | :--- |
| `/pf-deep <key>` | Keshav 三阶段组会式精读 | 结合 OCR 结构树与用户 PDF 疑问批注写入 `## 🔍 精读` 并执行 `paperforge deep-finalize <key>` |
| `/pf-paper <key>` | 交互式论文问答 | 不强制要求 OCR；结论可沉淀至 Living Memory Card |
| `/pf-status` / `/pf-sync` / `/pf-ocr` | 机械运维命令 | 走标准 JSON 契约，不人工 `grep` 猜测路径 |

运行 `paperforge-daemon skill-sync-all` 可将 `~/.paperforge/skills/paperforge/` 同步至所有已注册 Vault 与 Agent 工作区。

---

## 七、目录结构参考（`.paperforge/` 隐藏引擎布局）

```text
Vault/
├── .paperforge/                    ← 对 Obsidian 隐藏的引擎与派生索引目录
│   ├── ocr/<ZoteroKey>/            ← blocks.raw.jsonl、render/fulltext.md、图表裁剪源文件
│   ├── indexes/
│   │   ├── paperforge.db           ← SQLite SSOT（FTS5 + sqlite-vec vec0 + 批注 + 记忆）
│   │   ├── formal-library.json     ← 规范文献索引快照
│   │   └── .state-seq.json         ← 原子变更序号（驱动 Obsidian 实时刷新）
│   ├── backups/                    ← 升级/维护备份
│   └── exports/                    ← 可选：传统 Better BibTeX 导出目录
├── Resources/
│   └── Literature/                 ← 正式文献工作区（或按 domain 组织）
│       └── <domain>/<ZoteroKey> - <Title>/
│           ├── <ZoteroKey>.md      ← 主笔记（frontmatter + 精读内容 + 图表嵌入）
│           ├── annotations.jsonl   ← 无损 PDF 侧车批注
│           ├── assets/             ← <KEY>_figure_*.jpg / <KEY>_table_*.jpg / <KEY>_ann_*.jpg
│           └── ai/
│               ├── memory-card.json
│               └── discussion.md
├── Bases/
│   └── Literature Hub.base         ← 单一文献库总表视图
├── <平台相关>skills/paperforge/    ← Agent Skill 文件（由 Skill Hub 管理）
├── paperforge.json                 ← Vault 配置
└── .obsidian/plugins/paperforge/   ← Obsidian Thin-Client 插件
```

> 老版本 `System/PaperForge/` Vault 可在设置页决策树主卡一键升级，或执行 `paperforge upgrade --apply --fast-cutover --json` 在 3 秒内无损迁移至 `.paperforge/`。

---

## 协议与致谢

- 协议：[CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)（仅限非商业使用）。
- 致谢：基于 [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR)、[Obsidian](https://obsidian.md)、[Zotero](https://www.zotero.org/) 与 [sqlite-vec](https://github.com/asg017/sqlite-vec) 等开源项目构建。
