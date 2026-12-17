# 常见问题

## 为什么文献库显示未就绪？

文献库模块只需要两个条件：有效的 Zotero 数据目录路径（包含 `zotero.sqlite`），以及一次成功的同步运行。

PaperForge 默认通过只读在线快照**直接读取 `zotero.sqlite`**，**不再强制要求安装 Better BibTeX（BBT）**。请在 **设置 → PaperForge → 引导 / 文献库** 中检查 Zotero 数据目录路径，然后在概览或控制中心点击 **同步文献库**。

---

## 免费离线本地模式和可选云端 OCR 有什么区别？

- **100% 免费离线核心（零 API Key）**：
  - `zotero.sqlite` 只读快照直连同步与单一原生 `.base` 文献工作台（`Bases/Literature Hub.base`）。
  - 桌面级 PDF 阅读器（`multiply` 真荧光笔、人机双层批注、6 维活研究记忆卡片）。
  - SQLite FTS5 元数据极速搜索，以及**原生数字 PDF 本地文本提取（`native_pdf`，基于 `pypdfium2`）**与内置本地 ONNX 语义检索（`potion-multilingual-128M` + `sqlite-vec` 或本地 Ollama），全程零云端上传。
  - 全部 **16 个原生 MCP 工具**，供 AI Agent 溯源阅读、批注与精读。
- **可选云端版面 OCR（PaddleOCR，自备 Key）**：
  - 仅在需要深度版面解析扫描版 PDF、复杂多栏公式、多级 OCR 目录树或高精度图表裁剪目录时按需开启。
  - 原始 Tier-0 OCR 识别块会永久缓存在 `.paperforge/ocr/<key>/`，未来 `paperforge-ocr` 结构规则升级时可**零 API 费本地重建**。

---

## OCR 提取为什么会失败？

OCR 失败通常由以下原因导致：Zotero 中缺少 PDF 附件、PDF 文件损坏或加密、接口限流，或启用了云端 OCR 但 PaddleOCR API Key 配置有误。

请在 **`Bases/Literature Hub.base`** 文献工作台或 **设置 → PaperForge → 模块配置 → 文档解析（OCR）** 中查看状态并运行诊断。确认 Zotero 中 PDF 附件存在后重试；如为原生数字 PDF 且不希望配置云端 Key，也可使用本地离线文本提取模式。

---

## 如何重建向量索引？

打开 **设置 → PaperForge → 模块配置 → 智能检索**（或控制中心），点击 **重建索引**。

在以下情况后可能需要重建：新增大量论文、在本地 ONNX（`potion-multilingual-128M` / `gte-multilingual-base`）、Ollama 与云端嵌入模型之间切换、或索引标记为过期。构建过程会实时流式显示进度。

---

## 还需要手动导出 Better BibTeX（BBT）JSON 文件吗？

**不需要。** PaperForge 默认采用安全的只读 SQLite Online Backup 快照直接同步 `zotero.sqlite`，不会锁库也不会改写 Zotero 数据库。

BBT JSON 导出仅作为可选兼容模式保留；使用默认的 `zotero.sqlite` 模式时，每次在 Zotero 中增删或修改文献后，直接在 PaperForge 点击 **同步文献库** 即可。

---

## 如何卸载 PaperForge？

1. 在 **Obsidian 设置 → 第三方插件 → PaperForge** 中禁用并卸载插件（或删除 `<vault>/.obsidian/plugins/paperforge/`）。
2. 删除保管库内的隐藏数据目录：**`<vault>/.paperforge/`**（包含 SQLite 索引、OCR 缓存与软删除回收站）。
3. *（可选）* 删除跨库共享的本机运行环境目录：**`~/.paperforge/`**（包含 `paperforge-daemon`、独立 `uv` Python 与本地 ONNX 模型）。

你的 Zotero 数据、原始 PDF 和 Markdown 文献笔记不会被破坏性修改，将完整保留。

---

## 为什么 PaperForge 不内置在线文献下载功能？

1. 人类主导的文献检索与 Zotero 收集能够最大程度保证题录完整性和可复现性。
2. PaperForge 专注于构建基于 Zotero + Obsidian 的本地优先阅读、PDF 批注、语义记忆与 MCP 证据底座，可与专用文献检索 Skill 无缝配合。
