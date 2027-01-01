# PaperForge 功能说明（`v2.1.14`）

## 零 Python 纯 Rust 内核：面向研究者与 AI Agent

PaperForge 已全面运行在 **100% Zero-Python 纯 Rust 内核**（`paperforge-daemon` + 4 个伴生二进制：`paperforge-ocr-rs v0.2.2`、`paperforge-trans v0.4.4`、`paperforge-fetch v0.1.7`、`paperforge-embed v0.2.0`）之上，**无需安装 Python、`uv` 或 `pip`**：

1. **内置 7+1 多源文献抓取与校园网 WebVPN 解锁（`paperforge-fetch`）** — 在 Obsidian 内直接跨 **7 个默认 OA/TDM/题录源 + 可选 SemanticScholar** 检索下载全文，遇付费墙支持 **Chrome 校园网 WebVPN 交互解锁**，并自动归入指定 Zotero 集合与「我的课题」。
2. **本地离线 `native_pdf` + 可选云端版面 OCR（`paperforge-ocr-rs`）** — 原生数字 PDF 零 API 费本地提取；扫描版 PDF、复杂公式与图表裁剪按需接入云端 PaddleOCR / MinerU（BYOK），Tier-0 真值永久缓存，算法升级后零费本地重建。
3. **首日即用本地 ONNX 混合检索（`paperforge-embed`）** — `sync` 完成后立即使用 `potion-multilingual-128M` 生成 `:meta_abstract` 本地向量，第一天即可中英跨语种检索并获得 TF-IDF + 向量关联推荐；OCR 完成后自动升级全文与图表分块向量。
4. **16 个原生 MCP 工具与 6 维活研究记忆** — 原生支持 Claude Code、Codex（TOML）、Cursor 与 Windsurf（含 `paperforge_paper_board`、`paperforge_pull`、`paperforge_retrieve`、`paperforge_related`、`paperforge_deep_read` 等）。

---

## PaperForge Hub、统一 SQLite 课题树与只读 Zotero 同步

- 通过只读在线快照直连 **`zotero.sqlite`**（无需 Better BibTeX、绝不锁库），搭配 **EasyScholar `.cc`** 4 层防封禁精准期刊指标。
- **`PaperForge Hub.base`** 支持 **`[表格 | 卡片]`** 视图切换、2,000+ 行流畅虚拟滚动、左侧 `224px` **统一 SQLite 课题树**（`我的课题` `<0.5ms` 移动零向量重建 + `pf-inbox` 收件箱分流 + 只读 Zotero 集合）、**底部浮动操作坞**以及 **`38×38` 悬浮动作球**。

---

## 桌面级 PDF 阅读器、4 模式实时双语翻译与流式重构

- **视口缩放与暗色保真**：`Ctrl + 滚轮` 光标锚点缩放（`25%–400%`）+ 高清瓦片、单行 `40px` 工具栏、`Shift + 滚轮` 横向看宽表，精确 XObject 图框保护的 Oklab 暗色模式让病理/荧光配图保持原色。
- **4 模式实时双语翻译（`paperforge-trans`）**：一键切换 **`原文`**、**`覆盖`**、**`双语`**、**`并排`**（左右双栏缩放滚动同步），阅读时按住 **`Alt`** 即可瞬时透视原文。
- **流式重构阅读器（`Reconstruct`）**：将双栏密集 PDF 或 JATS XML 重排为纯净单栏双语阅读视图与规范临床表格。
- **无损人机双层批注**：`mix-blend-mode: multiply` 真荧光笔存入 `<workspace>/annotations.jsonl` 与 SQLite，配合持久撤销 Toast（`ToastQueue`），绝不改动原 PDF。

---

## 6-Tab 设置中心 v2.1 与 AI Agent 集成

全部配置按职责收拢于 **6 个清爽分页**（`概览`、`文献库与 Zotero`、`解析与语义检索`、`阅读与实时翻译`、`检索抓取与 WebVPN`、`存储与维护`），所有密钥均加密存入操作系统钥匙串。

在 **设置 → Tab 6 → Agent 集成** 一键配置，或执行：

```bash
paperforge-daemon mcp-install --vault "<VAULT_DIR>" --platform claude   # 可选 codex | cursor | windsurf
paperforge-daemon mcp-check --vault "<VAULT_DIR>" --platform claude --probe-mcp
paperforge-daemon skill sync-hub
paperforge-daemon skill-sync-all
```
