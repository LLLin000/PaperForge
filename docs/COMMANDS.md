# PaperForge 命令、RPC 与 MCP 参考（`v2.1.14` — Zero-Python Rust Core）

> **权威真源**：本文档直接对齐 [`crates/paperforge-daemon/src/main.rs`](../crates/paperforge-daemon/src/main.rs)、[`crates/paperforge-daemon/src/kernel_router.rs`](../crates/paperforge-daemon/src/kernel_router.rs)、[`crates/paperforge-daemon/src/mcp.rs`](../crates/paperforge-daemon/src/mcp.rs) 与 [`tests/ipc_route_manifest.json`](../tests/ipc_route_manifest.json)。
>
> 自 `v2.1.11`（ADR-024）起，原 Python `paperforge` CLI、`install-runtime` 与 `index` / `index.run` 已全部退役；所有功能统一由单一原生 Rust 守护进程 **`paperforge-daemon`** 与 4 个伴生 Rust 二进制提供。

---

## 1. `paperforge-daemon` 独立命令行入口

二进制默认位于 `~/.paperforge/bin/paperforge-daemon(.exe)`。

### 1.1 运行模式与基础参数

```bash
paperforge-daemon --version                                        # 输出版本号（如 paperforge-daemon 2.1.14）
paperforge-daemon --help                                           # 打印完整命令行帮助
paperforge-daemon --stdio [--idle-timeout 300] [--parent-pid PID]  # Obsidian JSON-RPC + 双工 NDJSON 守护模式
paperforge-daemon --mcp [--vault <VAULT_DIR>]                      # 启动 MCP stdio 服务端（暴露全部 16 个工具）
```

> 内部守护辅助参数（由插件/守护进程自动调度，无需手动执行）：`--finalize-on-parent-exit`（老库升级延迟重型搬迁）、`--reap-on-parent-exit <PPID> <CPID>`（macOS kqueue 子进程收割）。

### 1.2 独立 CLI 子命令（无需启动 `--stdio`）

| 命令 | 说明 |
| :--- | :--- |
| `paperforge-daemon agent-brief [--vault <DIR>] [--paper <KEY>]` | 极速返回 Vault 路径、健康度、活跃任务、文献统计、集合、能力清单与可选单篇快照 |
| `paperforge-daemon paper-board [--vault <DIR>] --key <KEY>` | 单篇 3 层认知黑板（Tier 1 原文/结构/图表清单、Tier 2 批注、Tier 3 折叠 AI 指针） |
| `paperforge-daemon pull [--vault <DIR>] --key <KEY> --kind <KIND> [--ids ID1,ID2] [--author <A>] [--lens <L>] [--page <N>]` | 按 ID 懒加载折叠项（`memory` / `annotations` / `reading_log` / `structure` / `objects`） |
| `paperforge-daemon ocr-upgrades [--vault <DIR>] [--key <KEY>] [--clear-quarantine]` | 检视可零费本地重建结构的 OCR 论文，或清除单篇/全库隔离标记 |
| `paperforge-daemon agent-sessions [--vault <DIR>]` | 列出当前在线的 MCP Agent 会话状态（`~/.paperforge/state/agent-sessions.json`） |
| `paperforge-daemon agent-onboarding [--vault <DIR>] [--lang zh\|en] [--binary <PATH>]` | 生成面向 AI Agent 的标准配置与引导 JSON |
| `paperforge-daemon mcp-config [--vault <DIR>] [--platform <PLAT>] [--binary <PATH>]` | 生成目标平台的 MCP 配置片段（`codex` 额外输出 `toml_snippet`） |
| `paperforge-daemon mcp-install [--vault <DIR>] [--platform <PLAT>] [--binary <PATH>]` | 无损写入 Vault 本地 MCP 配置（`.mcp.json` / `.cursor/mcp.json` / `opencode.json`） |
| `paperforge-daemon mcp-check [--vault <DIR>] [--platform <PLAT>] [--skill-dir <DIR>] [--mcp-config <PATH>] [--probe-mcp] [--register]` | 自检 MCP 配置、Skill 完整性并可选执行真实 JSON-RPC 握手（`--probe-mcp`） |
| `paperforge-daemon skill sync-hub` | 将离线 Skills 包同步至本机 Hub（`~/.paperforge/skills/paperforge/`） |
| `paperforge-daemon skill-sync-all` | 将 Skill Hub 同步分发到所有已探测到的本地 AI Agent 工作区 |

支持 `--platform` 值：`claude`、`codex`、`cursor`、`windsurf`、`opencode`、`github_copilot`、`cline`、`augment`、`trae`。

---

## 2. 全部 16 个原生 MCP 工具（`paperforge-daemon --mcp`）

`--mcp` 支持双帧协议（NDJSON 与 LSP `Content-Length`），内置 `-32700` 解析容错保活与 `--` 参数隔离。

| 分类 | MCP 工具名 | 职责与核心行为 |
| :--- | :--- | :--- |
| **会话与发现** | `paperforge_brief` | 会话预检：返回 Vault 路径、运行时健康、活跃任务、文献统计、集合、能力清单与可选单篇快照，并自动修复缺失日志/索引 |
| | `paperforge_search` | 基于标题、摘要、作者、期刊、领域、集合、记忆卡片与批注的 FTS5 检索（支持 `--org-folder` / 课题过滤与连字符生物医学词） |
| | `paperforge_library_query` | 支持过滤与分页的 SQLite SSOT 文献库表快照 |
| | `paperforge_related` | 融合质心向量 k-NN、库内引文共现与 Title+Abstract TF-IDF 的关联文献发现与桥接证据 |
| **黑板与原文** | `paperforge_paper_board` | 3 层单篇认知黑板：Tier 1 主体清单/结构/图表、Tier 2 人类高亮与提问、Tier 3 折叠 AI 产物指针 |
| | `paperforge_pull` | 按 ID 懒加载黑板折叠项（`memory`、`annotations`、`reading_log`、`structure`、`objects`） |
| | `paperforge_paper_context` | 单篇完整上下文包（结构树、全文路径、批注、活研究记忆） |
| | `paperforge_read_paper` | 按页码区间或章节读取 OCR 全文或原生 PDF，带 `[p.N·anchor_id]` 定位标记与对象目录 |
| | `paperforge_view_pdf` | 视觉检视图表裁切 PNG、归一化 bbox 截图或按需动态渲染整页高清 PNG |
| | `paperforge_retrieve` | 跨 OCR 正文与向量的混合/BM25 证据检索（`deep=true` 强制走 FTS5 BM25） |
| **批注、精读与记忆** | `paperforge_annotate_batch` | 坐标回跳校验并原子写入 AI PDF 侧车批注（支持 `dry_run`、`strict`、`linked_anchors`、Mermaid/SVG 视觉卡片） |
| | `paperforge_annotations` | 管理侧车批注：`list`、`adopt`（采纳 AI 标注）、`clear_agent`（按视角清理）或 `delete` |
| | `paperforge_deep_read` | 零 Shell 执行三遍精读正式笔记全流程：`prepare`（脚手架与图表映射）、`validate`（校验笔记）、`finalize`（更新精读状态） |
| | `paperforge_memory_refine` | 原位更新单个或多个活研究记忆维度（6 个标准维度或自定义 `^[a-z0-9_]{2,32}$`） |
| | `paperforge_log_write` | 追加 `reading_log`（支持物理页码溯源）、`project_log` 或可复用 `methodology` 方法卡片 |
| **任务控制** | `paperforge_job` | 查询或控制原生 Rust 后台流水线：`status`、`ocr`（`OCR → Memory → Auto-Embed`）、`embed`、`sync`、`reconcile` 或 `cancel` |

---

## 3. 原生 Daemon JSON-RPC 路由族（`--stdio` 模式）

Obsidian 插件（`PaperForgeClient`）通过 `--stdio` 双工通道调用以下原生 RPC 路由（全部受 `scripts/check_ipc_route_coverage.mjs` + `tests/ipc_route_manifest.json` 门禁锁定）：

### 3.1 守护进程、状态与任务调度
- **健康与生命周期**：`ping`、`shutdown`、`daemon.health`、`daemon.trim`、`agent.sessions`、`kernel.state`、`kernel.capabilities`
- **引擎缓存与队列**：`engine.status`、`engine.resolve_key`、`engine.invalidate`、`activity.list`、`activity.cancel`
- **后台异步任务**：`job.submit`（`embed` / `upgrade.heal` 等）、`job.stream`、`job.list`、`job.cancel`、`retrieve.cancel`
- **通知总线**：`notice.list`、`notice.ack`、`notice.push`

### 3.2 统一课题整理（`org.*`）与 Vault / 存储治理
- **SQLite 课题树（`org_ops.rs`）**：
  - `org.tree` — 读取完整嵌套课题树与文献计数
  - `org.folder.create` / `org.folder.rename` / `org.folder.delete` — `<0.5ms` ACID 增删改（删文件夹永不删论文）
  - `org.assign` — 批量归类论文，选择性原子投影 `projects: [...]` 至受影响 `.md` 笔记（零向量重建）
- **Vault 与存储运维**：
  - `vault.snapshot` / `storage.snapshot`、`vault.papers`、`vault.reconcile`
  - `storage.browse`、`storage.trash.items`、`storage.op.start`、`storage.op.status`、`storage.op.cancel`
  - `upgrade.finalize_heavy_cutover`、`upgrade.finalize_on_parent_exit`

### 3.3 原生伴生引擎桥接（`native.*` & `sdk.ocr.*`）
- **Fetch & WebVPN（`paperforge-fetch v0.1.7`）**：
  `native.fetch.status`、`native.fetch.search`（7+1 源模糊检索）、`native.fetch.run`（批量抓取归档）、`native.fetch.unlock`（Chrome 解锁）、`native.fetch.schools`、`native.fetch.diagnostics`、`native.fetch.configure`、`native.fetch.login`
- **实时双语翻译（`paperforge-trans v0.4.4`）**：
  `native.trans.status`、`native.trans.paper_status`、`native.trans.start`、`native.trans.layout`（缓存优先 `trans-layout.<lang>.json`）、`native.trans.render`、`native.trans.pdf`（出版级译文 PDF）
- **流式重构阅读器（`crates/paperforge-reconstruct/`）**：
  `native.reconstruct.status`、`native.reconstruct.render`
- **本地 ONNX 向量引擎（`paperforge-embed v0.2.0`）**：
  `native.embed.status`、`native.embed.search`、`native.embed.index`、`native.embed.relations`、`embed.warmup`、`embed.model_status`、`embed.trigger_auto`、`embed.retry_auto`、`embed.pause_auto`、`embed.resume_auto`
- **OCR 引擎与升级（`paperforge-ocr-rs v0.2.2`）**：
  `sdk.ocr.capability`、`sdk.ocr.doctor`、`sdk.ocr.providers`、`ocr.upgrades`、`ocr.upgrade_clear_quarantine`、`ocr.rebuild_structure`
- **直连 Zotero、坐标回跳与服务商探活**：
  `native.zotero.discover`、`native.zotero.collections`、`native.ground.quote`、`native.provider.models`、`native.provider.test`

---

## 4. 守护进程内嵌 CLI 分发路由（`kernel_router.rs`）

以下 Vault 级命令由插件通过 `--stdio` CLI 封装路由或内部原生调度直接执行（全部在 `crates/paperforge-daemon` 内纯 Rust 运行，零 Python 依赖）：

| 命令族 | 典型调用路由（均支持 `--json`） | 说明 |
| :--- | :--- | :--- |
| **认证与凭据** | `auth status` / `auth set <kind>` / `auth delete <kind>` | OS 钥匙串托管（`ocr` / `embed` / `easyscholar` 等），绝不返回明文密钥 |
| **配置管理** | `config list` / `config set <k> <v>` / `config validate` / `config migrate --dry-run` | Schema v2 `paperforge.json` 读写、校验与 v1→v2 迁移 |
| **同步与笔记** | `sync [--dry-run]`、`note set-flag --key <K> --field <F> --value <V>`、`zotero detect` | 只读 `zotero.sqlite` 快照同步、EasyScholar `.cc`、Day-1 `:meta_abstract` 向量 |
| **OCR 与冲突** | `ocr [--dry-run] [--all]`、`ocr list`、`ocr test-connection`、`ocr conflicts`、`ocr resolve-conflict <K> --action ...`、`engine sync-ocr-plan` | 统一 `OCR → Memory → Auto-Embed` 流水线与冲突消解 |
| **检索与关联** | `search "<q>"`、`retrieve "<q>" [--deep]`、`related <K>`、`read <K> --source auto`、`paper-lookup`、`paper-status`、`paper-board` | 混合检索、关联图谱与只读状态查询 |
| **批注与记忆** | `annotations list\|add\|update\|delete\|adopt\|promote\|clear-agent\|pdf-info\|fulltext-preview`、`memory-card get\|history\|refine\|clear\|base-snapshot`、`reading-log [--correct\|--source-check]`、`project-log` | 无损 PDF 侧车批注、6 维活研究记忆与纯 Rust 永久阅读日志 |
| **存储与版本** | `storage report\|compact\|cache-quarantine\|backups-quarantine\|trash-restore\|trash-purge`、`versions list\|show\|backups\|paths\|restore\|reset-live`、`memory status\|restore-backup` | 存储治理、回收站恢复与 OCR 版本历史回滚 |
| **渲染与修复** | `render audit\|reconcile\|promote-r\|accept-proposal`、`reconcile --scope all`、`repair`、`action list\|describe\|run library.prune` | 渲染审计、R/P 事务晋升与孤儿 OCR 目录安全回收 |
| **升级与体检** | `upgrade --plan\|--apply --fast-cutover\|--heal\|--refresh-assets\|--rollback`、`probe <mod>\|all`、`dashboard`、`doctor [--reconcile]`、`runtime status`、`runtime-health` | 老库排他迁移、自愈回滚与诚实状态探针 |
| **Embedding 与 Agent** | `embed status\|list-models\|test-connection\|migrate`、`mcp-config`、`mcp-install`、`mcp-check`、`agent-onboarding`、`agent-sessions`、`skill sync-hub`、`skill-sync-all` | 向量引擎管理、MCP 4 宿主接入与离线 Skills 同步 |

---

## 5. 已退役历史命令对照（请勿在新脚本中使用）

| 已退役命令 | v2.1.14 替代方案 |
| :--- | :--- |
| `paperforge-daemon install-runtime` / `paperforge runtime install\|update\|repair` | 已随 ADR-024 移除（Zero-Python Rust Core 无需 Python / `uv` 运行时）；通过 Obsidian Express Setup 或 `companion-bins.ts` 管理纯 Rust 二进制 |
| `paperforge index` / `index.run` | 统一收敛为原生 Rust `ocr`（`OCR → build_memory_db → maybe_trigger_auto_embed`）与 `ocr --dry-run` |
| `paperforge setup --modular` / `pip install paperforge` | 使用 Obsidian Settings Express Setup 或直接下载独立 `paperforge-daemon` 二进制 |
| `paperforge query-plan` / `paperforge inspect` / `paperforge deep-reading` | 分别由 `paperforge_brief` + `paperforge_search`/`paperforge_retrieve`、`paperforge_paper_board`、`paperforge_deep_read` 接管 |
