# PaperForge 故障排除

> 适用版本：`v2.0.23+`

---

## 1. 插件无法加载或状态栏显示红点

1. 确认 `<vault>/.obsidian/plugins/paperforge/` 下包含 `main.js`、`manifest.json`、`styles.css`。
2. 如从旧版升级后异常，建议删除 `paperforge` 插件目录后通过社区插件市场 / BRAT 重新安装，并按 `Ctrl+Shift+I` 打开开发者控制台查看具体报错。
3. 若状态栏 `PaperForge` 指示灯为红色，打开 **设置 → PaperForge → 概览** 点击重试/启动守护进程，或在终端运行：
   ```bash
   paperforge doctor --json
   ```

---

## 2. 运行时未安装、版本不匹配或守护进程异常

Obsidian 插件内置 `paperforge-daemon` 会自动通过便携 `uv` 在 `~/.paperforge/runtime/` 安装与插件版本匹配的隔离 Python 3.12 运行时（无需手动配置系统 Python）。

如遇到安全软件拦截或运行时损坏：
- 优先在 **设置 → PaperForge → 概览** 主卡片按引导一键修复；
- 如使用独立 CLI 环境，可运行：
  ```bash
  python -m pip install --upgrade "paperforge==<PLUGIN_VERSION>"
  python -m paperforge runtime repair --expected-version <PLUGIN_VERSION>
  ```

---

## 3. Zotero 同步后没有生成笔记

1. **直接读取 `zotero.sqlite`（默认）**：PaperForge 已不再依赖 Better BibTeX；请确认 **设置 → 模块配置 → 文献库** 中的 Zotero 数据目录包含 `zotero.sqlite` 与 `storage/`。
2. **集合范围门禁（Scope Gate）**：自 `2.0.13` 起，首次同步需明确勾选 Zotero 导入集合（或启用全库同步 `["*"]`），未勾选时同步会安全拒绝以避免大库误导入。
3. 若出现路径或状态分歧，运行诊断与修复：
   ```bash
   paperforge doctor --json
   paperforge repair --fix-paths --json
   ```

---

## 4. OCR 一直 `pending` 或状态卡在 `incomplete`

1. **确认 API Key 位置**：OCR Token 加密存储在系统钥匙串（OS Keyring）中，不再依赖明文 `.env`。请在 **设置 → 模块配置 → 文献解析服务 (OCR)** 检查或重填 Token（CLI 用户可运行 `paperforge auth set ocr`）。
2. **检查接口连通性**：
   ```bash
   paperforge ocr --diagnose
   ```
3. **本地零成本结构修复**：若原始 OCR 块（`.paperforge/ocr/<KEY>/`）已存在但状态显示 `incomplete` 或目录缺失，可直接点击插件提示中的本地修复或执行（**0 远程 OCR 费用**）：
   ```bash
   paperforge ocr rebuild <KEY> --structure-only
   ```

---

## 5. 本地语义向量（`potion-multilingual-128M`）未就绪或未自动建向量

1. 正常情况下，OCR 或索引完成后守护进程会自动触发增量向量构建；若论文停留在 `已 OCR`（`indexed_text_only`），可在右侧 Companion 面板直接点击 **「补全向量」**。
2. 检查后台活动中心（点击右下角状态栏 `PaperForge`）：确认语义向量队列未处于「暂停」状态。
3. 命令行检查模型与增量补全状态：
   ```bash
   paperforge embed-model status --json
   paperforge embed status --probe --json
   paperforge embed build --resume --json
   ```

---

## 6. PDF 阅读器加载失败或 `/pf-deep` 无反应

- **PDF 无法打开**：确认 Zotero 对应条目存在本地 PDF 附件，且可在 Base 工作台右键或 CLI `paperforge inspect <KEY> --json` 定位 PDF 路径。
- **`/pf-deep` 无反应**：需确认 `paperforge-daemon mcp-check --vault <VAULT_DIR> --platform <PLATFORM> --probe-mcp` 通过，且 AI Agent 具有访问目标 Vault 的权限；查看待精读队列可运行 `paperforge deep-reading --verbose`。

---

## 7. 常用诊断命令速查

```bash
paperforge status --json          # 查看全库与流水线状态
paperforge doctor --json          # 验证安装、Keyring 与依赖健康
paperforge inspect <KEY> --json   # 单篇 6 阶段只读链路诊断
paperforge repair --fix --json    # 修复路径或索引状态分歧
```

更多见 [命令参考](COMMANDS.md)。
