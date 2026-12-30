# PaperForge 故障排除指南（`v2.1.14`）

> 适用版本：**`v2.1.14`（Zero-Python Rust Core — ADR-024）**。如仍遇到未覆盖问题，请在 **设置 → PaperForge → Tab 6（存储与维护）** 复制脱敏诊断报告并提交 Issue。

---

## 1. 插件无法加载或状态栏持续红点

1. 确认 `<vault>/.obsidian/plugins/paperforge/` 内存在 `main.js`、`manifest.json` 与 `styles.css`。
2. 打开 **设置 → PaperForge → Tab 1（概览）** 查看顶部状态卡片，按引导重试拉起 `paperforge-daemon`。
3. 检查本机 `~/.paperforge/bin/` 下是否存在 `paperforge-daemon`（Windows 为 `paperforge-daemon.exe`）且未被杀毒软件/Windows Defender 隔离：
   ```bash
   ~/.paperforge/bin/paperforge-daemon --version
   ```

---

## 2. Windows 伴生二进制更新报 `EPERM` / `EBUSY` 或退出后进程残留

- **文件锁保护**：`v2.1.14` 已在 `native-daemon.ts` 与 `companion-bins.ts` 中全面启用 **`replaceFileAtomicWithRetry`**，并在下载失败时等待文件流关闭后清理 `.tmp`。若仍因安全软件实时扫描导致写入受阻，可将 `~/.paperforge/bin/` 加入防病毒白名单后在 **设置 → Tab 1** 点击重试。
- **零孤儿进程退出**：守护进程已通过 Windows OS Job Object（Linux 为主线程 `PR_SET_PDEATHSIG`，macOS 为 `kqueue` reaper）绑定 Obsidian 父进程。正常或强制结束 Obsidian 后，所有子进程（`daemon`/`ocr-rs`/`trans`/`fetch`/`embed`）会在 **3 秒内自动退出**。若发现旧版本残留进程，手动结束旧 `paperforge-daemon.exe` 后重启 Obsidian 即可。

---

## 3. Zotero 同步未生成笔记或提示范围未选

1. **无需 Better BibTeX**：确认 **设置 → Tab 2（文献库与 Zotero）** 中指向包含 `zotero.sqlite` 与 `storage/` 的 Zotero 数据目录。PaperForge 使用只读在线快照，即使 Zotero 正在运行/WAL 写入也不会锁库。
2. **集合导入范围门禁**：首次同步需在设置中勾选至少一个 Zotero 集合（或显式勾选全库导入），以防大型文库意外全量导入。
3. **EasyScholar 指标暂缺**：`www.easyscholar.cc` 内置 4 层防封禁保护（单次同步最多查 `25` 个未缓存期刊，命中 `429`/`403` 自动冷却 `15 分钟`），未查完的期刊会在后续同步自动渐进补全。

---

## 4. OCR 卡在 `仅 PDF` / `待修复` 或未自动建立向量

1. **核对密钥与服务商**：在 **设置 → Tab 3（解析与语义检索）** 检查 OCR Provider（原生数字 PDF 可选零 API 费的本地 `native_pdf`；扫描版 PDF 需在系统钥匙串保存有效的 PaddleOCR / MinerU Token）并点击 **测试连接**。
   - 注意：HTTP `401`/`403` 鉴权失败不会把论文误标为 `待修复`，修正密钥后重新点击 **建立索引** 即可。
2. **零费用本地结构重建**：若 `.paperforge/ocr/<KEY>/` 中已缓存 Tier-0 原始 OCR 块但目录/图表缺失，可在 PDF 左侧目录栏点击 **「重新解析结构」**（0 云端费用）或在命令行查看待升级清单：
   ```bash
   paperforge-daemon ocr-upgrades --vault "<VAULT_DIR>"
   ```
3. **自动向量未完成**：OCR 完成后守护进程会自动触发 `paperforge-embed` 增量建向量；若论文停留在 `已 OCR`，请检查右下角悬浮球队列是否暂停，或确认 **Settings → Tab 3** 中本地 ONNX 模型（`potion-multilingual-128M`）已下载就绪。

---

## 5. 文献抓取（Fetch）提示 `needs_login` 或校园网 WebVPN 失效

1. 在 **设置 → Tab 5（检索抓取与 WebVPN）** 核对所选高校 WebVPN 地址或系统代理设置（`HTTP_PROXY`/`HTTPS_PROXY` 均已自动透传）。
2. 当抓取卡片显示 **`needs_login`** 或付费墙拦截时，点击 **「在 Chrome 中解锁」**，在弹出的 Chrome 窗口完成校园网统一身份认证或人机验证后返回 Obsidian，PaperForge 会自动刷新会话状态；随后点击该条目的单篇重试按钮即可。
3. 若未配置 WebVPN，状态会诚实显示为 `direct` / `oa_only`（仅使用开源 OA 与 TDM 源），属于正常状态而非报错。

---

## 6. 实时双语翻译（`paperforge-trans`）或流式重构（`Reconstruct`）异常

1. 在 **设置 → Tab 4（阅读与实时翻译）** 点击测试翻译模型连接：
   - 云端 OpenAI 兼容网关：确认 API Key 已保存至系统钥匙串且 Base URL 与模型名正确；
   - 本地 Ollama：确认 Ollama 正在运行且目标模型已 `ollama pull`（缺失模型会诚实提示 `model_found: false`，绝不假绿）。
2. 确认 `~/.paperforge/bin/` 中同时存在 `paperforge-trans` 与 `paperforge-ocr-rs`（`v0.4.4` 复用同级 `paperforge-ocr-rs` 进行版面分析）。

---

## 7. AI Agent MCP 连接失败或 `/pf-deep` 无响应

1. 执行真实 JSON-RPC 握手探活（替换 `<platform>` 为 `claude` / `codex` / `cursor` / `windsurf`）：
   ```bash
   paperforge-daemon mcp-check --vault "<VAULT_DIR>" --platform <platform> --probe-mcp
   ```
2. **Codex 用户**：确认已将 `paperforge-daemon mcp-config --vault "<VAULT_DIR>" --platform codex` 输出的 `[mcp_servers.paperforge]` TOML 片段正确写入 `~/.codex/config.toml`。
3. **无源码机器缺少 Skills**：在 **设置 → Tab 6 → Agent 集成** 重新同步技能包，或执行：
   ```bash
   paperforge-daemon skill sync-hub
   paperforge-daemon skill-sync-all
   ```

---

## 8. 老库迁移中断或需要回滚

若从旧版 `System/PaperForge/` 升级中断（例如 Windows 杀软阻塞大目录搬迁）：
- 重启 Obsidian（`finalize_on_parent_exit` 遇异常也会自动重拉宿主），打开 **设置 → Tab 6（存储与维护）** 选择 **继续自愈** 或点击 **一键无损回滚**，所有备份与软删文件均安全保留在 `.paperforge/trash/` 中。

更多命令与参数见 [命令参考](COMMANDS.md)。
