# PaperForge 用户使用手册（`v2.1.14`）

> 适用版本：**`v2.1.14`（Zero-Python Rust Core — ADR-024）**  
> 架构：Obsidian Thin-Client 插件 + 原生 Rust `paperforge-daemon` + 4 个伴生 Rust 二进制（`ocr-rs v0.2.2` / `trans v0.4.4` / `fetch v0.1.7` / `embed v0.2.0`）+ 零依赖离线 Skills。

---

## 一、整体架构与核心理念

PaperForge 将 Zotero 文献库、多源全文获取、双语精读与 Obsidian 长期科研记忆融为一体：

1. **零 Python 前置**：所有后端逻辑均由 `~/.paperforge/bin/paperforge-daemon` 与 4 个纯 Rust 伴生二进制运行，终端用户彻底无需 Python、`uv` 或 `pip`。
2. **本地优先 & 人类笔记主权**：核心能力（Zotero 只读同步、Hub 与课题树、7+1 开源文献抓取、PDF 阅读批注、`native_pdf` 提取、首日 `:meta_abstract` 本地 ONNX 语义搜索、16 个 MCP 工具）100% 免费本地运行；用户 `.md` 笔记保持清爽，绝不未经同意注入机器记忆块。
3. **诚实探针与可恢复治理**：所有状态探针严格杜绝“假绿”；删除与老库迁移均通过 `.paperforge/trash/` 与排他屏障保护，支持一键回滚。

---

## 二、6-Tab 设置中心（Settings v2.1）

| 分页 | 核心配置项与交互说明 |
| :--- | :--- |
| **1. 概览（Overview）** | 确定性状态卡片（含首次 Express Setup、老库迁移引导与引擎更新提示）、4 伴生二进制状态与快捷同步入口 |
| **2. 文献库与 Zotero** | Zotero 数据目录（只读快照直连 `zotero.sqlite`，无需 Better BibTeX）、分类导入范围门禁、EasyScholar `.cc` 密钥（4 层防封禁：90d 命中/7d 未命中缓存、`0.35s` 限频、单次 `25` 刊上限渐进补全、`15m` 熔断） |
| **3. 解析与语义检索** | OCR 模式切换（离线 `native_pdf` vs 云端 PaddleOCR / MinerU）、本地 ONNX 模型管理（`potion-multilingual-128M` / 重排器）、云端或本地 Ollama 向量提供方配置与独立连通性测试 |
| **4. 阅读与实时翻译** | 暗色模式（Oklab 精确图像框保护）、默认翻译视图（`original` / `overlay` / `bilingual` / `side_by_side`）、目标语言、翻译 LLM API 或本地 Ollama 模型列表拉取 |
| **5. 检索抓取与 WebVPN** | 7+1 文献检索源配置、高校 WebVPN 列表选择与自定义 URL、**在 Chrome 中登录/解锁**、Unpaywall 邮箱与默认 Zotero 归档集合 |
| **6. 存储与维护** | 存储空间浏览器、SQLite 压缩、`.paperforge/trash/` 回收站恢复与长按清空、老库升级/回滚、Agent MCP（Claude / Codex TOML / Cursor / Windsurf）配置与离线 Skills 同步、高级开发者选项 |

---

## 三、PaperForge Hub、统一 SQLite 课题树与文献抓取

### 3.1 PaperForge Hub（`[表格 | 卡片]` + 2,000+ 行虚拟滚动）
- 打开 `Bases/PaperForge Hub.base`：在 **`[表格 | 卡片]`** 两种布局间无缝切换，表格支持冻结像素列宽拖拽、2,000+ 文献零跳顶虚拟滚动以及 Obsidian 复选框隔离保护。
- **6 状态标准词表**：全界面（Hub / Companion / PDF / 悬浮球 / 设置）统一使用 **`无 PDF`**、**`仅 PDF`**、**`索引中`**、**`已 OCR`**、**`已索引`**、**`待修复`**（加可选 `已精读`）。
- **左侧 `224px` 统一 SQLite 课题树**：
  - **`我的课题`**：支持多级嵌套课题文件夹与拖拽归档；所有变更在 `paperforge.db` 内 `<0.5ms` 完成并原子镜像到 `.paperforge/config/org-snapshot.json`，**移动课题 0 次触发向量重建**，并仅对受影响 `.md` 笔记更新 `projects: [...]`。
  - **`pf-inbox` 收件箱状态机**：待筛查新文献自动汇入收件箱，归入课题或筛查后自动流转。
  - **`Zotero 集合 [只读]`**：保持上游只读镜像，绝不与本地课题整理互相覆盖。
- **底部浮动操作坞**：勾选论文即浮现 **`[移入课题 ▾]`**、**`[导出 ▾]`**、**`[建立索引]`**（原生 Rust `ocr --dry-run` 预检确认后执行 `OCR → Memory → Auto-Embed`）与 **`补抓缺失 PDF`**。

### 3.2 内置 7+1 多源文献抓取与校园网 WebVPN 解锁（`paperforge-fetch v0.1.7`）
- **入口**：点击右下角 `38×38` 悬浮球 → **文献抓取**，或在 Hub 对 `无 PDF` 文献点击 **补抓缺失 PDF**。
- **检索与批量导入**：支持跨 **7 个默认 OA/TDM/题录源 + 可选 SemanticScholar（`7+1`）** 模糊检索、多行粘贴 DOI/PMID/arXiv、或直接拖入 `.bib` / `.ris` 文件，自动归档至选定的 Zotero 集合与 `我的课题`。
- **校园网 WebVPN Chrome 解锁**：遇到需要高校认证或出版商人机校验的论文时，任务如实显示 `needs_login`；点击 **在 Chrome 中解锁** 完成交互登录后，PaperForge 自动同步登录态并支持单篇重试下载。

---

## 四、桌面级 PDF 阅读器、4 模式双语翻译与流式重构

### 4.1 视口缩放与精确框暗色模式
- 单行 `40px` 紧凑工具栏，`Ctrl + 滚轮` 实现 PDF.js 级光标锚点缩放（`25%–400%`），高倍缩放（`>= 1.85×`）自动挂载高清视口瓦片保证文字锐利；`Shift + 滚轮` 横向平推宽表。
- Oklab 感知暗色模式结合 PDF.js CTM 提取的精确图像 XObject 边界框，保证病理切片、荧光显微与医学影像图保持原色，纯文本与浅灰框柔和反色。

### 4.2 4 模式实时双语翻译（`paperforge-trans v0.4.4`）
在阅读器工具栏或悬浮球中切换 4 种阅读模式：
1. **`原文（Original）`**：标准原始 PDF 视图。
2. **`覆盖（Overlay）`**：按归一化坐标原地覆盖译文，自动避让图表、表格与公式。
3. **`双语（Bilingual）`**：译文与原文交错对照。
4. **`并排（Side-by-Side）`**：左右双栏并排阅读，支持缩放与滚动双向防抖对齐。

> **快捷技巧**：在任意翻译模式下按住 **`Alt`** 键即可瞬间透视对应段落的原始英文。

### 4.3 流式重构阅读器（`crates/paperforge-reconstruct/`）
对多栏密集排版或 JATS XML 论文，可一键切换至 **重构流式阅读视图**，自动还原章节层级、临床三线表与纯净的双语排版，消除传统 PDF 栏间跳行与中英混杂。

### 4.4 无损人机双层批注与 Companion 伴读面板
- **侧车无损存储**：高亮（`mix-blend-mode: multiply`）、下划线、删除线、框选截图、画笔与便签均写入 `<workspace>/annotations.jsonl` 并镜像至 SQLite，绝不改写原 PDF 字节；删除批注弹出**持久撤销 Toast（`ToastQueue`）**直到用户确认或撤销。
- **右侧 Companion 4 视角**：单篇模式下提供 **`大纲`**（OCR 章节树与一键跳页）、**`记忆`**（6 维活研究记忆，支持行内编辑、未保存草稿保护、历史回溯与坐标回跳）、**`图表`**（裁切图表清单与暗室灯箱缩放）与 **`批注`**（`全部 / 我的 / AI` 过滤与一键采纳 AI 证据框）。

---

## 五、首日即用混合检索与关联图谱

- **首日 `:meta_abstract` 本地向量**：`sync` 结束后，`paperforge-embed v0.2.0` 自动在本地 CPU 用 `potion-multilingual-128M` 为新文献建立标题+摘要向量，第一天即可通过悬浮球或 Spotlight（`Alt+K` / `Ctrl+O`）执行中英跨语种混合语义检索；OCR 完成后自动升级为正文与图表分块向量。
- **证据过滤与诚实降级**：检索支持 `AbortController` 与 Rust 协作取消；当本地向量不可用时诚实提示已降级至全文关键词（FTS5）模式。
- **关联论文图谱（`related`）**：融合 Title+Abstract TF-IDF、语义向量 k-NN 与库内引文共现，输出真实 `pdf_anchor` 与桥接证据角色。
- **写作引用补全**：在 Markdown 笔记中输入 `[@` 触发多词模糊引用补全（内置中文输入法 IME 保护，候选期回车绝不误提交）。

---

## 六、AI Agent 集成（16 个原生 MCP 工具 + 离线 Skills）

- **4 大主流宿主一键接入**：支持 **Claude Code**（`.mcp.json`）、**Codex**（自动输出标准 TOML 配置段）、**Cursor**（`.cursor/mcp.json`）与 **Windsurf**（另兼容 OpenCode / Cline / Copilot）。
- **16 个原生 MCP 工具**：覆盖检索（`paperforge_search` / `paperforge_retrieve` / `paperforge_related`）、3 层认知黑板与懒加载（`paperforge_paper_board` / `paperforge_pull`）、原文与视觉原图（`paperforge_read_paper` / `paperforge_view_pdf`）、批注与活记忆（`paperforge_annotate_batch` / `paperforge_annotations` / `paperforge_memory_refine` / `paperforge_log_write`）、零 Shell 三遍精读（`paperforge_deep_read`）与任务控制（`paperforge_job`）。完整清单见 [docs/COMMANDS.md](COMMANDS.md)。
- **零依赖离线 Skills**：无源码环境下插件自动从 GitHub Release 拉取并校验 `paperforge-skills-<tag>.tar.gz`，同步 `/pf-deep`、`/pf-paper`、`/pf-sync`、`/pf-ocr` 与 `/pf-status`。

---

## 七、版本历史、存储治理与老库迁移

- **OCR 版本历史与安全恢复**：在 Companion 或菜单打开版本历史，可预览不同结构版本的产物差异并安全恢复，切换后自动刷新 `vault_state_seq` 同步全部界面。
- **老库排他迁移与回滚**：从 `v1.5` `System/PaperForge/` 迁移到 `.paperforge/` 时，由 RAII `ExclusiveBarrierGuard` 排他保护并支持 `<3s` 快速切流、退出后重型整理与一键无损回滚。详见 [docs/update-upgrade.md](update-upgrade.md)。
