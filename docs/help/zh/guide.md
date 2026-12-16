# PaperForge 功能说明

## Agent 如何利用 PaperForge 文献库

PaperForge 为 AI Agent 与研究者提供了统一的本地文献基础设施：

1. **本地离线文本提取 + 可选云端版面 OCR（`paperforge-ocr`）** — 原生数字 PDF 支持基于 `pypdfium2` 的**零 API 费本地离线提取（`native_pdf`）**；需要解析扫描版 PDF、复杂公式、多级目录树与高精度图表裁剪时，可按需开启云端版面 OCR（PaddleOCR），由独立可热升级的 `paperforge-ocr` 引擎完成结构化提取，原始 Tier-0 块永久缓存，未来升级规则可零 API 费本地重建（`--structure-only`）。
2. **零 API 费本地混合检索** — 内置轻量极速本地语义模型（`potion-multilingual-128M` + 本地 ONNX 重排器）与 SQLite FTS5 + `sqlite-vec`，无需外部 API Key 即可跨题录、正文段落与图表标题混合检索，并在提取/OCR 完成后自动增量补全向量。
3. **16 个原生 MCP 工具与 6 维活研究记忆** — Agent 可通过原生 Rust MCP 服务（`paperforge_paper_board`、`paperforge_pull`、`paperforge_retrieve`、`paperforge_related`、`paperforge_deep_read` 等）按精确页码坐标溯源阅读、零 Shell 完成三阶段精读，并将结论沉淀至 6 维 Living Paper Memory。

---

## 文献库与单一 Base 工作台

PaperForge 通过只读 SQLite Online Backup 快照**直接连接 `zotero.sqlite`**（不再强制安装 Better BibTeX），不锁库、不改坏原库。同步后在 `Bases/Literature Hub.base` 单一工作台按**学科领域、专题集合、影响因子（IF）、批注与记忆数、索引及精读状态**毫秒级筛选与排序；右侧学科集合侧栏实时呈现全流程进度。

---

## 原生级 PDF 阅读器与双层批注

内置基于原生 `loadPdfJs()` 的 PDF 阅读器：

- **光标锚点缩放与零空白翻页**：`Ctrl + 滚轮` 原位缩放（`25%–400%`）不滚屏、`Shift + 滚轮` 横向看宽表、点击百分比复位 `100%`，视口有界预渲染保证快速滚动不留空白页。
- **真荧光笔叠色**：基于 `mix-blend-mode: multiply` 让文字在上、色条在下，批注保存于 `<workspace>/annotations.jsonl` 并同步至 SQLite，绝不改动原 PDF。
- **人机双层协作**：AI 精读证据以虚线底纹与悬停卡片落标于原文精确坐标，可一键采纳为个人批注或写入研究记忆；左侧 `目录` 栏直接展示 OCR 结构树、图表目录与 **「重新解析结构」** 按钮。

---

## 智能检索（零 API 费开箱即用）

PaperForge 默认内置本地 `potion-multilingual-128M` 模型与 FTS5 + `sqlite-vec` 混合检索：

- `search` — 跨标题、摘要、作者、期刊、领域的极速元数据检索
- `retrieve --deep` — 融合正文与图表标题的 RRF 混合语义检索（完全本地零 API 费；亦可在设置中按需切换云端模型或 Ollama）
- `related` — 基于语义质心与库内引文发现相关论文与桥接证据

---

## Agent 集成（16 个原生 MCP 工具）

在 **设置 → PaperForge → 模块配置 → Agent 集成** 一键配置，或执行：

```bash
paperforge-daemon mcp-install --vault <VAULT_DIR> --platform claude
paperforge-daemon mcp-check --vault <VAULT_DIR> --platform claude --probe-mcp
paperforge-daemon skill-sync-all
```

支持 Claude Code、Cursor、Codex、OpenCode、Windsurf、GitHub Copilot、Cline 等主流 AI Agent 平台。
