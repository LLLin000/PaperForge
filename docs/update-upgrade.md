# 更新与升级指南（`v2.1.14`）

> 适用版本：**`v2.1.14`（Zero-Python Rust Core — ADR-024）**。全流程零 `pip`、零 `uv`、零 Python 环境维护。

---

## 1. 插件更新（Obsidian 桌面端）

- **BRAT / 社区插件市场用户**：在 **Obsidian 设置 → 第三方插件** 中点击检查更新并重载插件即可。
  - 想提前体验内测版（`2.1.14-beta.x`）可使用 BRAT 订阅预发布通道，不影响稳定版用户。
- **手动安装用户**：从 [GitHub Releases](https://github.com/LLLin000/PaperForge/releases) 下载新版 `main.js`、`manifest.json` 与 `styles.css` 覆盖 `<vault>/.obsidian/plugins/paperforge/`。

---

## 2. Rust 守护进程与 4 个伴生二进制自动热更新

当插件更新且 `paperforge/plugin/package.json` 中的 `minEngineVersion` 或伴生版本提升时，无需任何终端操作：

1. 打开 **设置 → PaperForge → Tab 1（概览）**，状态卡片自动提示可用引擎更新并一键拉齐：
   - 核心守护进程：`paperforge-daemon`
   - 4 个伴生 Rust 二进制：`paperforge-ocr-rs v0.2.2`、`paperforge-trans v0.4.4`、`paperforge-fetch v0.1.7`、`paperforge-embed v0.2.0`
   - 离线 Skills 包：`paperforge-skills-<tag>.tar.gz`
2. 所有文件均按官方 `checksums.txt` 执行 **SHA-256 严格校验** 后部署至 `~/.paperforge/bin/`。
3. **Windows 锁文件安全替换**：热替换前自动排干活跃进程并走 `replaceFileAtomicWithRetry` 退避重试，避免 Windows Defender 或文件句柄占用导致更新失败。

---

## 3. 从 Python 时代（`v2.0.x`）平滑升级至 Zero-Python（`v2.1.11+`）

- 你的 **Vault 数据（`.paperforge/indexes/paperforge.db`、`.paperforge/ocr/`、文献 `.md` 笔记、`annotations.jsonl`）与系统钥匙串中的 API 密钥完全兼容**，直接升级插件即可无缝接管。
- 升级完成后，旧版遗留在本机的 `~/.paperforge/runtime/`（历史 `uv` / Python 3.12 隔离目录）已不再被 PaperForge 使用，可放心手动删除以释放磁盘空间。

---

## 4. 零 OCR 费本地结构升级（`paperforge-ocr-rs`）

当 `paperforge-ocr-rs` 发布更优的版面排序、公式处理或图表配对版本时：

- **无需再次支付云端 OCR 费用**：原始 Tier-0 OCR 块永久缓存在 `.paperforge/ocr/<KEY>/`。
- **升级方式**：
  1. 在 **设置 → Tab 1 / Tab 6** 或资产升级卡片中一键触发本地重建；
  2. 阅读单篇论文时在 PDF 左侧大纲栏点击 **「重新解析结构」**；
  3. 命令行检查待升级篇目：
     ```bash
     paperforge-daemon ocr-upgrades --vault "<VAULT_DIR>"
     ```
- 结构重建完成后，守护进程会自动增量更新 `paperforge.db` 与语义向量。

---

## 5. 老版 `System/PaperForge/` Vault 排他迁移与一键回滚

如果你仍在使用早期 `v1.5` 的 `System/PaperForge/` 目录布局：

1. **升级前建议备份**（可选额外保险）：`paperforge.json`、`Resources/` 文献笔记与 `.paperforge/`（或 `System/PaperForge/`）。API 密钥在系统钥匙串中，无需备份 `.env`。
2. 打开 **设置 → PaperForge → 概览**，点击 **「安全升级至 `.paperforge/` 布局」**：
   - 全链路获取 RAII **`ExclusiveBarrierGuard`** 排他屏障，自动停止活跃任务防止并发写冲突；
   - 默认执行 **`<3s` 快速切流**，超大型缓存搬迁自动延迟至退出阶段（`finalize_on_parent_exit`），即使遇到杀软阻断也会记录故障并自动重拉 Obsidian 宿主；
   - 任何时候若不满意，可在 **设置 → Tab 6（存储与维护）** 点击 **「一键无损回滚」** 完整复原。
3. 所有常规清理与孤儿文件裁剪均先进入 `.paperforge/trash/` 安全回收站，可在 Tab 6 随时恢复。

早期历史迁移留档见 [`docs/archive/README.md`](archive/README.md)；常见问题见 [故障排除](troubleshooting.md)。
