# 更新与升级

> 适用版本：`v2.0.23+`

---

## 1. 插件更新（Obsidian 桌面端）

- **社区插件市场 / BRAT 用户**：直接在 Obsidian 设置的「第三方插件」中检查并一键更新，重启或重载插件即可生效。
- **手动安装用户**：从 [GitHub Releases](https://github.com/LLLin000/PaperForge/releases) 下载新版 `main.js`、`manifest.json`、`styles.css` 覆盖 `<vault>/.obsidian/plugins/paperforge/`。

---

## 2. 守护进程、托管运行时与 `paperforge-ocr` 升级

自 `v2.0` 起，桌面端不再要求用户手动执行 `pip` 升级：

- 打开 **设置 → PaperForge → 概览**，当检测到新版 `paperforge-daemon`、隔离 Python 运行时或独立伴随引擎 `paperforge-ocr` 时，顶部决策树卡片会直接引导一键平滑更新（均在 `~/.paperforge/` 隔离目录完成，不触碰系统 Python）。
- 若使用 **独立 CLI / 无头服务器** 部署，使用以下命令行升级：
  ```bash
  python -m pip install --upgrade "paperforge[vector]"
  python -m paperforge runtime update --expected-version <NEW_PLUGIN_VERSION>
  ```
- 若托管环境损坏需重建：
  ```bash
  python -m paperforge runtime repair --expected-version <PLUGIN_VERSION>
  ```

---

## 3. 零 OCR 费本地结构升级（`paperforge-ocr`）

当你升级到包含新版标题层级、图表匹配或排版算法的 PaperForge 版本后：

- **无需重新花钱跑云端 OCR**：本地 `.paperforge/ocr/<KEY>/` 中永久缓存了原始 Tier-0 OCR 块。
- **三种零费升级方式**：
  1. **控制中心批量升级**：概览/存储面板提示有结构升级时点击一键升级；
  2. **阅读单篇时按需升级**：打开旧结构论文时自动触发或点击 PDF 结构目录栏的 **「重新解析结构」**；
  3. **命令行快速重建**：
     ```bash
     paperforge ocr rebuild --all --structure-only
     ```
- 每次结构重建完成后，守护进程都会**自动触发增量语义向量补全**。

---

## 4. 升级前建议备份与安全回收站

- **推荐备份目录**：
  - `.paperforge/indexes/paperforge.db`（核心数据库与向量）与 `.paperforge/ocr/`（Tier-0 OCR 缓存）
  - `Resources/`（正式文献笔记、侧车批注 `annotations.jsonl` 与图表资产）
  - `paperforge.json`（Vault 配置）
- **凭据说明**：API Key 已加密存储在操作系统钥匙串（OS Keyring）中，无需额外备份 `.env`。
- **误删兜底**：所有由 PaperForge 执行的清理/裁剪操作均先进入 `.paperforge/trash/` 安全回收站，可在 **设置 → PaperForge → 存储空间** 一键放回原处。

---

## 5. 历史大版本迁移

- 老版 `System/PaperForge/` 目录结构的 Vault，可在 **设置 → PaperForge → 概览** 点击 `<3s` 无损快速迁移，或运行 `paperforge upgrade --apply --fast-cutover --json`。
- 早期历史参考：[MIGRATION-v1.2.md](MIGRATION-v1.2.md)、[MIGRATION-v1.4.md](MIGRATION-v1.4.md)。

相关排障见 [故障排除](troubleshooting.md)。
