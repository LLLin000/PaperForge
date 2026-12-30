# 常见问题（`v2.1.14`）

## 为什么文献库显示未就绪？

文献库模块需要有效的 Zotero 数据目录（包含 `zotero.sqlite` 与 `storage/`）、至少勾选一个导入集合范围，以及一次成功的同步。

PaperForge 默认通过只读在线快照**直接读取 `zotero.sqlite`**，**不再需要 Better BibTeX（BBT）**。请在 **设置 → PaperForge → Tab 2（文献库与 Zotero）** 检查路径与导入范围后点击 **同步文献库**。

---

## 还需要安装 Python、Conda 或 `uv` 吗？

**完全不需要。** 自 `v2.1.11`（ADR-024）起，PaperForge 已全面运行在 **Zero-Python 纯 Rust 内核**（`paperforge-daemon` + 4 个伴生二进制：`paperforge-ocr-rs`、`paperforge-trans`、`paperforge-fetch`、`paperforge-embed`）之上，由插件自动校验并部署到 `~/.paperforge/bin/`。

---

## 免费本地核心和可选 BYOK 密钥有什么区别？

- **100% 免费本地优先核心（零 API Key）**：
  - `zotero.sqlite` 只读同步、PaperForge Hub（`[表格 | 卡片]`）、统一 SQLite 课题树（`我的课题` / `pf-inbox`）与悬浮动作球。
  - 内置 **7+1 多源文献抓取**与校园网 WebVPN Chrome 解锁（`paperforge-fetch`）。
  - 桌面级 PDF 阅读器（`multiply` 真荧光笔、Oklab 暗色模式、人机双层批注、持久撤销）+ 重构流式阅读器。
  - 原生数字 PDF 本地离线提取（`native_pdf`）、**首日即用本地 ONNX 语义检索**（`potion-multilingual-128M` 生成 `:meta_abstract`）、本地 Ollama 翻译/向量，以及全部 **16 个原生 MCP 工具**。
- **可选 BYOK 增强（密钥加密存于操作系统钥匙串）**：
  - **云端版面 OCR**（PaddleOCR / MinerU）：处理扫描版 PDF、复杂公式与高精度图表裁剪（Tier-0 本地永久缓存，未来升级零费重建）。
  - **云端翻译 LLM** 或 **云端向量模型**（硅基流动、百炼、智谱、OpenAI 或自定义 OpenAI 兼容网关）。
  - **精确 JCR 期刊指标**：EasyScholar（`.cc` 接口 + 4 层防封禁保护）。

---

## 内置文献抓取与校园网 WebVPN Chrome 解锁怎么用？

点击右下角 **`38×38` 悬浮动作球 → 文献抓取**（或在 Hub 对缺 PDF 条目点击 **补抓缺失 PDF**），即可跨 **7 个默认 OA/TDM/题录源 + 可选 SemanticScholar** 模糊搜索、粘贴 DOI/PMID/arXiv 或拖入 `.bib`/`.ris` 文件批量获取全文。

在 **设置 → Tab 5（检索抓取与 WebVPN）** 配置所属高校 WebVPN 或出版商入口；遇到需要认证的论文时卡片会显示 `needs_login`，点击 **在 Chrome 中解锁** 完成登录后，PaperForge 会自动回刷登录状态、重试下载，并将 PDF 自动归入目标 Zotero 集合与「我的课题」。

---

## 为什么 OCR 失败或停留在「仅 PDF」？

常见原因包括 Zotero 缺少 PDF 附件、PDF 损坏或加密，或云端 OCR 密钥填写有误（注意：HTTP `401`/`403` 鉴权错误会诚实保持「仅 PDF」，不会误标为「待修复」）。

请确认 Zotero 附件存在并在 **设置 → Tab 3（解析与语义检索）** 测试连接；原生数字 PDF 也可直接使用零 API 费的本地 `native_pdf` 模式。若本地已有 Tier-0 缓存，可在 PDF 左侧目录栏点击 **重新解析结构** 零费用重建。

---

## 如何重建向量索引或检查本地语义检索？

`sync` 会自动完成首日 `:meta_abstract` 本地 ONNX 建向量（`potion-multilingual-128M`），OCR 完成后会自动触发增量全文建向量。

如需查看本地模型状态、切换本地 ONNX / Ollama / 云端向量模型或手动重建索引，请前往 **设置 → Tab 3（解析与语义检索）**。

---

## 如何迁移老版 `System/PaperForge/` 库或安全卸载？

- **老库安全迁移**：在 **设置 → Tab 1（概览）** 一键触发受 RAII 排他屏障保护的 `<3s` 快速迁移至 `.paperforge/`，并随时可在 **Tab 6（存储与维护）** 一键无损回滚。
- **安全卸载**：
  1. 在 **Obsidian 设置 → 第三方插件 → PaperForge** 中禁用并移除插件（或删除 `<vault>/.obsidian/plugins/paperforge/`）。
  2. 删除库内隐藏数据目录 **`<vault>/.paperforge/`**（索引、OCR 缓存与软删回收站）。
  3. *（可选）* 删除跨库共享的本机二进制与模型目录 **`~/.paperforge/`**。

你的 Zotero 数据库、原始 PDF 与人类主权 Markdown 文献笔记均不会被破坏性修改，完整保留。
