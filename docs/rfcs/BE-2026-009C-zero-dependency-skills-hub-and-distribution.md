---
rfc_id: BE-2026-009C-zero-dependency-skills-hub-and-distribution
title: "零依赖 Skills Hub 分发部署与 python3 -I 脚本契约"
type: backend
tier: T2
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-30
target_version: "2.1.14"
pr_or_commit: "22bea4ea"
related_rfcs:
  - XC-2026-003-storage-locks-atomic-io-recovery
  - XC-2026-005-error-erp-honest-degradation
  - XC-2026-007-human-sovereign-notes-and-zotero-boundary
  - BE-2026-009A-daemon-ipc-transport-and-route-coverage
  - BE-2026-009B-rust-mcp-server-and-probe
  - FS-2026-008C-state-driven-vault-health-and-healing
contracts:
  - "AGT-011"
  - "AGT-012"
  - "AGT-013"
  - "AGT-015"
  - "CFG-012"
---

# [BE] 零依赖 Skills Hub 分发部署与 python3 -I 脚本契约 活 RFC 与闭环设计文档

```yaml rfc-status
module: "AI 助手与扩展"
ceo_summary: "零依赖 Skills Hub tarball 校验与原子替换已闭环；待全新零源码机实网安装升级演练。"
stage: ci_green
owned_paths:
  - "paperforge/skills/paperforge/scripts/pf_bootstrap.py"
  - "paperforge/skills/paperforge/scripts/pf_deep.py"
  - "crates/paperforge-daemon/src/mcp.rs"
release_gates:
  cuj_e2e: ["CUJ-12"]
  perf_budget: "Zero-Python 校验与 atomic_replace_dir 4 次重试"
  upgrade_compat: "坏 agent-installs.json fail-closed 与单飞锁"
  rollback_safe: true
rings:
  outer: done
  middle: done
  l1: done
  l2: pending
rigor:
  six_dim: done
  domain: na
open_gaps: 0
ceo_decisions: []
verified_commit: "e970df98"
```

> **使用说明**：本文件聚焦 `009 协议与扩展` 族中的 **零依赖 Skills Hub、Release tarball 分发校验链路、`skill sync-hub` / `skill-sync-all` 传播与 `python3 -I` 隔离脚本契约** 单一后端子系统（T2）。
> 同族 Daemon `--stdio` 传输（含 `skill-sync-all` 的 `KERNEL_ROUTES` 元数据修正）见 [BE-2026-009A-daemon-ipc-transport-and-route-coverage](BE-2026-009A-daemon-ipc-transport-and-route-coverage.md)；MCP 工具与 `mcp-check` 状态衔接见 [BE-2026-009B-rust-mcp-server-and-probe](BE-2026-009B-rust-mcp-server-and-probe.md)。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)，架构底线见 [AGENTS.md](../../AGENTS.md)。审计基线：commit `8dc0a378`（溯源原全量规范 2026-12-29 Wave 1 审计归档快照）。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - `ensureSkillsBundleDownloaded`（`companion-bins.ts:1890-2130`）已落地官方 `github.com` `checksums.txt` SHA-256 强制校验 + 流式纯 Node `.tar.gz` 安全解压（拦截路径穿越/软链/`__pycache__`/`.pyc` + 体积上限）与原子替换；
  - `skill_sync_exit_code` 非零退出码、`sync_skill_hub_with_paths` `PFResult` 信封 + `.skill-meta.json` 写错上抛、`is_safe_registered_skill_dir` 路径安全门禁、`computeSkillTreeDigest` 全树摘要与同步后原子签名均已落地；
  - `pf_bootstrap.py` 与 `pf_deep.py` 已彻底清除 ADR-024 残留，统一尊重 `PAPERFORGE_HOME` 与 v2 `.paperforge` 布局、`zotero_key` 穿越/Windows 保留名拦截、全量原子写盘（0 处裸 `.write_text(`）与无损快照回滚；
  - 自动化验证：`python3 -I` 隔离行为套件 **8/8**、Rust Daemon **336/336** + Reconstruct **18/18**、Vitest **112 文件 / 1,471**、Preflight **12/12 PASS**、IPC **87 CLI / 58 RPC / 2 job**。
- **✅ Loop 2 源码深审发现与修复闭环（3 项已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **P1 · 插件升级在零源码机始终按版本刷新 Skills tarball**（`paperforge/plugin/src/main.ts:3414-3427`）：在 `if (shouldRefreshHub)` 内改为始终调用 `ensureSkillsBundleDownloaded(pluginVersion, ...)`（由其内部按 `meta.tag` 精确快路径跳过），根除升级后冻结旧版技能的隐患。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **P1 · `atomic_replace_dir` 原子计数器 nonce + 4× Windows 重试退避 & `read_agent_installs_file` 坏 JSON Fail-Closed**（`crates/paperforge-daemon/src/mcp.rs:851-965, 1765-1772, 1966-1968`）：消除 Windows Defender 瞬时锁与并发撞名，且损坏 `agent-installs.json` 不再被静默清空覆盖。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **P1 · `ensureSkillsBundleDownloaded` 单飞锁与显式 `proxyUrl` 优先**（`paperforge/plugin/src/services/companion-bins.ts:1910-2066`）：新增模块级 in-flight `Map` 去重并在 `proxyUrl` 非空时绕过 `opts.fetchBuffer`（与 [FS-2026-005C](FS-2026-005C-credentials-keyring-and-companion-updater.md) 共址闭环）。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - **真机物理验收项**：
    - [ ] 全新零源码机端到端演练（无 git 仓、无 Python `paperforge` 包、自定义 `PAPERFORGE_HOME`）验证 tarball 下载、SHA-256、升级刷新、4 宿主定制保留与 `python3 -I` 实库运行；
    - [ ] 隔离临时库运行 `python3 scripts/ci_real_e2e.py`。
  - **有意不做（Non-Goals / 延后边界）**：绝不在零依赖 Skills 中引入 `pip`/`uv`/第三方 Python 包；不修改 `--stdio` 传输与 MCP JSON-RPC 协议层（归 [BE-2026-009A](BE-2026-009A-daemon-ipc-transport-and-route-coverage.md) / [BE-2026-009B](BE-2026-009B-rust-mcp-server-and-probe.md)）。

---

## 一、背景、目标与单一职责边界（Stage 0）

### 1.1 问题背景与核心收益
- **问题/痛点**：
  1. **发布断链**：CI 打包上传了 `paperforge-skills-<tag>.tar.gz` 与 `SHA256SUMS`，但插件与 Daemon 均无下载解压逻辑，导致脱离开发源码仓的纯 Zero-Python 用户首次 `skill sync-hub` 必败。
  2. **升级冻结与签名失真**：插件启动只要检测到 Hub `paperforge/skills/paperforge/SKILL.md` 已存在即跳过 `skillSyncHub()`，升级后永久冻结在旧版；`computeSkillSyncSignature` 仅哈希 `paperforge/skills/paperforge/SKILL.md` 单文件；写回的是同步前旧 `agent-installs.json` 字节计算的签名且采用非原子写盘。
  3. **错误吞没与退出码失真**：`skill-sync-all` 失败仍返 `rc=0`；`skill sync-hub` 未返回 `PFResult` 信封、吞掉 `.skill-meta.json` 写错且子同步 `errors` 非空仍返 `ok: true`。
  4. **零依赖脚本历史债务**：`paperforge/skills/paperforge/scripts/pf_bootstrap.py` 忽略 `PAPERFORGE_HOME`、残留旧 `System/PaperForge` 默认值与已退役 Python `paperforge` 包 / `pointer.json` 探测逻辑（违背 ADR-024）、浅路径触发 `parents[4]` `IndexError`、错误分支 `sys.exit(0)`；`paperforge/skills/paperforge/scripts/pf_deep.py` 未拦截 `zotero_key` 路径遍历、非原子覆写主笔记与 `figure-map.json`、回滚误删原 `figure-map.json`、`validate-note` 漏传 `figure_map`。
- **可量化目标**：
  - **零源码机开箱部署 100%**：无 git 仓、无 Python `paperforge` 包、自定义 `PAPERFORGE_HOME` 下，Release tarball 经 SHA-256 fail-closed 校验后原子落盘 Hub，版本升级 100% 自动刷新。
  - **同步耗时与定制保护**：`skill-sync-all`（10 个注册副本）`< 150 ms`；签名短路命中时 0 次 RPC；用户定制副本 100% 保留（`customized_preserved`）。
  - **严格零依赖**：`paperforge/skills/paperforge/scripts/pf_bootstrap.py` 与 `paperforge/skills/paperforge/scripts/pf_deep.py` 在 `python3 -I` 隔离模式下零第三方包可独立运行，100% 尊重 `PAPERFORGE_HOME` 与 v2 `.paperforge/` 布局。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope**：
  - 核心技能包与隔离脚本：`paperforge/skills/paperforge/SKILL.md`、`paperforge/skills/paperforge/scripts/pf_bootstrap.py`、`paperforge/skills/paperforge/scripts/pf_deep.py`；
  - 科研技能分层资产（共 36 份业务 Markdown 资产，随 tarball 一并分发与全树摘要）：
    - `paperforge/skills/paperforge/atoms/`（8 份核心原子规范：`clarify-user-intent.md`、`extract-methodology-card.md`、`method-card-template.md`、`retrieval-routing.md`、`update-paper-memory.md`、`write-project-log.md`、`write-project-reading-log.md`、`write-reading-log-jsonl.md`，以及 `atoms/chart-reading/` 下 20 份学科图表判读原子规范 + `INDEX.md`）；
    - `paperforge/skills/paperforge/molecules/`（7 份组合任务分子：`annotate-paper-pdf.md`、`capture-project-knowledge.md`、`deep-analyze-paper.md`、`discover-papers.md`、`find-supporting-evidence.md`、`read-known-paper.md`、`synthesize-evidence-matrix.md`）；
    - `paperforge/skills/paperforge/workflows/`（`project-engineering.md`）。
  - 仓库内部架构评审技能包（7 份资产）：`paperforge/skills/architecture-review/SKILL.md`、`references/{adjudication-taxonomy.md,benchmark-cases.json,branches.md,fixtures.md}`、`scripts/{review_harness.py,skill_benchmark.py}`（合计 43 份非根/非引导资产，全目录共 49 文件）。
  - 发布与下载链路：`.github/workflows/publish.yml`、`scripts/fast_prerelease.py`、`paperforge/plugin/src/services/companion-bins.ts`（`ensureSkillsBundleDownloaded`）、`paperforge/plugin/src/services/native-daemon.ts`（tarball 拉取校验）。
  - 同步控制面与启动调度：`crates/paperforge-daemon/src/mcp.rs`（`resolve_packaged_skill_source_dir`、`is_safe_registered_skill_dir`、`atomic_replace_dir`、`sync_skill_hub_with_paths`）、`crates/paperforge-daemon/src/kernel_router.rs`（`skill-sync-all` 退出码）、`crates/paperforge-daemon/src/main.rs`（`skill-sync-all` 入口）、`paperforge/plugin/src/main.ts`（`computeSkillTreeDigest`、`skillSyncHub`/`skillSyncAll` 调度、`.skill-sync-sig.json`）。
- **Non-Goals**：
  - 不在零依赖 Skills 中引入 `pip`/`uv` 或任何第三方 Python 依赖。
  - 不修改 Daemon `--stdio` 传输、线程调度或 MCP JSON-RPC 协议层（见 [BE-2026-009A](BE-2026-009A-daemon-ipc-transport-and-route-coverage.md)、[BE-2026-009B](BE-2026-009B-rust-mcp-server-and-probe.md)）。
  - 不改动 Obsidian 视图层 UI 与 CSS 令牌。
- **零 Python 与伴随仓边界（ADR-024）**：Skills 脚本仅依赖 Python stdlib 在 `python3 -I` 下作为可选脚手架运行，严禁修改 `sys.path` 导入 `paperforge` 包或探测托管 Python 运行时（残留项已登记 `GAP-PROTO-12`）。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：本 RFC 在 `related_rfcs` 仅关联同族 [BE-2026-009A](BE-2026-009A-daemon-ipc-transport-and-route-coverage.md) 与 [BE-2026-009B](BE-2026-009B-rust-mcp-server-and-probe.md)；原子替换与用户 `.md` 笔记写盘保护准则遵循全仓 `XC-2026-003` 与 `XC-2026-007`，诚实错误上报遵循 `XC-2026-005`（不重复定义）。

---

## 二、外环：数据流、状态机与容错闭环设计（Stage 1 · 开工前冻结）

### 2.1 执行流水线与阶段不变量（Invariants）
```text
Entry: Release 资产 paperforge-skills-<tag>.tar.gz + SHA256SUMS / 本地开发源码树
  -> Stage 1 [下载校验与 Hub 原子更新 (skill sync-hub)]:
       - 插件下载/升级 daemon 时并行拉取 paperforge-skills-<tag>.tar.gz，强制校验 SHA256SUMS (fail-closed)
         并解压至 <PAPERFORGE_HOME>/bin/skills/paperforge (缺失时返回结构化错误 SKILL_BUNDLE_NOT_DOWNLOADED)；
       - 当 forceSync || !hubBytes || prevPluginVersion !== pluginVersion 时执行 skillSyncHub()；
       - 仅当源树摘要 != Hub 摘要时执行 atomic_replace_dir (stage -> digest 二次校验 -> rename bak -> rename dst -> 清理 bak)，
         并原子写 .skill-meta.json (写错必须上抛，返回统一 PFResult 信封)。
  -> Stage 2 [已注册 Agent 副本传播 (skill-sync-all)]:
       - 遍历 <PAPERFORGE_HOME>/agent-installs.json：失效条目剪枝；路径安全门禁 is_safe_registered_skill_dir
         (绝对路径、无 ..、叶目录名为 paperforge、非根/家目录直属层、拒绝指向 Hub 外部的软链或 Junction)；
       - 软链到 Hub 标 up_to_date；复制副本仅当 cur_digest == last_synced_digest (未定制) 时原子替换，否则保留 customized_preserved；
       - 任一 errors 非空或 ok == false 时必须返回非零退出码 rc != 0。
  -> Stage 3 [插件启动签名短路与严格成功契约]:
       - 签名输入 = pluginVersion + hub_digest (全树摘要) + 同步完成后最新 agent-installs.json SHA-256；
       - 仅满足 ok != false && hub_exists === true && 非空 hub_digest && errors.length === 0 && 5 项非负整数统计 时，
         先确保父目录存在再以 tmp + rename 原子写 <PAPERFORGE_HOME>/.skill-sync-sig.json；失败不落签名，下次启动重试。
  -> Stage 4 [隔离脚手架脚本运行 (python3 -I)]:
       - pf_bootstrap.py 与 pf_deep.py 严禁依赖非 stdlib 模块、严禁探测旧 Python paperforge 包；
       - 统一通过 os.environ.get("PAPERFORGE_HOME") or Path.home() / ".paperforge" 解析主目录，
         v2 优先探测 .paperforge (仅 legacy System/PaperForge 存在且无 .paperforge 时回退)；
       - 拦截 zotero_key 路径分隔符 / ..；写盘一律同目录 .tmp + os.replace；异常回滚保留原文件快照，错误分支 sys.exit(1)。
```

- **核心不变量**：
  1. **零覆写用户定制不变量**：绝不覆写 `cur_digest != last_synced_digest` 的用户定制副本，绝不穿透 Hub 外部软链目标。
  2. **原子替换与快照回滚不变量**：Hub/副本采用 `stage -> digest -> bak -> dst` 两段切换；`paperforge/skills/paperforge/scripts/pf_deep.py` 写主笔记与 `figure-map.json` 前必保留原内容用于回滚，严禁 `unlink` 原本已存在的文件。
  3. **严格成功签名不变量**：未满足零错误契约或使用旧字节算签时严禁落盘 `.skill-sync-sig.json`。
  4. **主目录单一来源不变量**：`PAPERFORGE_HOME` 在 Rust Daemon、Obsidian 插件与零依赖脚本中唯一对齐，严禁硬编码 `~/.paperforge` 绕过隔离环境。

### 2.2 全状态 × 异常与取消恢复矩阵

| 当前状态 | 触发事件 | 目标状态 | 持久化 / 进程动作 | 恢复 / 重试策略 |
| :--- | :--- | :--- | :--- | :--- |
| `missing` / `stale` | 插件启动 / 版本升级 / 手动刷新 | `synced` 或 `retry_pending` | 下载校验 Release tarball → 原子替换 Hub → 写 `.skill-meta.json` → `skill-sync-all` 传播未定制副本 | 仅严格成功（`errors=[]`）后以最新文件字节原子写 `.skill-sync-sig.json`；失败不落签名，下次启动自动重试 |
| `syncing` | tarball 下载失败或 SHA-256 失配 | `retry_pending` | fail-closed 丢弃暂存包，保留既有本地可用 Hub | 返回 `SKILL_BUNDLE_NOT_DOWNLOADED` / 校验错误码 |
| `syncing` | 副本为 Hub 软链 / 用户已定制 | `up_to_date` / `customized_preserved` | 跳过覆写，记录统计计数 | 绝不破坏用户手工定制 |
| `syncing` | `.skill-meta.json` 写失败或子安装 `errors` 非空 | `error`（`rc != 0`） | 经 `PFResult` 上抛错误，不写 `.skill-sync-sig.json` | 下次启动或手动刷新自动续跑 |
| `syncing` | 两段替换中途失败 | `rolled_back` | `atomic_replace_dir` 自动将 `.bak` 还原回 `dst` 并清理临时目录 | 保持旧版可用 |
| `invoked` (`python3 -I`) | 缺库 / 坏配置 / 写盘中断 / 非法 `zotero_key` | `ok` (`rc=0`) 或 `error` (`rc=1`) | 仅 stdlib；原子 `.tmp` + `os.replace`；失败还原原文件快照并输出结构化 JSON + 非零退出码 | 幂等重跑零残留、零损坏笔记 |

### 2.3 存储、Schema、安全与三轴量化预算（AGENTS Design Rule 4）
- **控制面状态文件（尊重 `PAPERFORGE_HOME`，缺省 `~/.paperforge`）**：

| 文件路径 | 所有者 | 写入机制与锁 | Schema 与兼容性要求 |
| :--- | :--- | :--- | :--- |
| `<PAPERFORGE_HOME>/agent-installs.json` | `mcp-check --register` / `skill-sync-all` | `atomic_write_bytes` | `schema_version: 1`，`installs[{ skill_dir, mcp_config, vault, link_mode, last_synced_digest, updated_at }]` |
| `<PAPERFORGE_HOME>/skills/.skill-meta.json` | `sync_skill_hub_with_paths` | `atomic_write_bytes`（写错必上抛） | `schema_version: 1`，`digest`、`paperforge_version`、`source_dir`、`updated_at` |
| `<PAPERFORGE_HOME>/.skill-sync-sig.json` | 插件 `paperforge/plugin/src/main.ts` | `mkdirSync` + tmp + rename | `{ sig: "<pluginVersion>:<hubDigest>:<agentInstallsSha256>" }` |

- **用户笔记与脚手架写盘边界**：仅 `pf_deep.py ensure-scaffold` 在用户显式触发精读时追加/更新精读区块，写前保留原快照，原子写盘，绝不破坏手写正文。
- **外网治理**：仅 GitHub Release / 镜像站拉取 `paperforge-skills-<tag>.tar.gz` 与 `SHA256SUMS` 涉及外网；强制 TTL 缓存去重、体积硬顶、SHA-256 强制校验 fail-closed、失败保留现有可用版本。
- **安全门禁**：`is_safe_registered_skill_dir` 拦截相对路径、`..`、非 `paperforge` 叶目录、文件系统根/家目录直属路径、以及指向 Hub 外部的软链或 Junction；`paperforge/skills/paperforge/scripts/pf_deep.py` 拦截 `zotero_key` 路径遍历。
- **三轴预算**：
  - 磁盘：Skill Hub 整树 `< 2 MB`；`atomic_replace_dir` 完成后立即清理 `.bak` 与 `.stage`。
  - 内存：单文件哈希/解压流式处理，无常驻守护占用。
  - 耗时：`skill-sync-all`（10 个注册副本）`< 150 ms`；签名短路命中 0 次 RPC。

---

## 三、中环：后端闭环实时落地台账（Stage 2 · 实时同步）

### 3.1 六维闭环审计总表

| # | 后端闭环维度 | 关键核验点 | 状态 | 源码落地锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **1** | **核心流水线与不变量** | Release tarball 下载消费、版本升级自动刷新、全树摘要短路 | `[x]` | `.github/workflows/publish.yml:312,363,408,484` 与 `scripts/fast_prerelease.py:174` 打包发布；`paperforge/plugin/src/services/companion-bins.ts` 实现 `ensureSkillsBundleDownloaded` 下载/SHA-256 校验/安全解压至 `<daemon_dir>/skills/paperforge`；`paperforge/plugin/src/main.ts` 升级自动刷新、全树摘要与同步后签名重算。 |
| **2** | **错误码与结构化协议** | `PFResult` 统一信封、错误分支非零退出码 | `[x]` | `crates/paperforge-daemon/src/kernel_router.rs:730-761,853-859` 与 `crates/paperforge-daemon/src/main.rs` 使用 `skill_sync_exit_code` 确保错误返回 `rc != 0`；`crates/paperforge-daemon/src/mcp.rs` `sync_skill_hub_with_paths` 返回 `PFResult` 信封（兼容扁平键）并在出错时退出 `1`；`paperforge/skills/paperforge/scripts/pf_bootstrap.py:248,258,280` 错误分支全部 `sys.exit(1)`。 |
| **3** | **原子持久化与回滚安全** | `atomic_replace_dir`、`.skill-sync-sig.json` 与 `paperforge/skills/paperforge/scripts/pf_deep.py` 原子写盘/回滚 | `[x]` | `crates/paperforge-daemon/src/mcp.rs` 两段切换回滚；`paperforge/plugin/src/main.ts` `mkdir + tmp + rename` 原子写签名；`crates/paperforge-daemon/src/mcp.rs` 上抛 `.skill-meta.json` 写错；`paperforge/skills/paperforge/scripts/pf_deep.py:77,99,1877-1879,1949` 全部改为同目录 `mkstemp + fsync + os.replace`（0 处裸 `.write_text(`）并按 `original_snapshots` 无损回滚。 |
| **4** | **隔离脚本零依赖契约** | `python3 -I` 独立运行、零 ADR-024 残留、`PAPERFORGE_HOME` 与 v2 `.paperforge` 默认布局 | `[x]` | `paperforge/skills/paperforge/scripts/pf_bootstrap.py:42,99,158,184` 与 `paperforge/skills/paperforge/scripts/pf_deep.py:133,156,2134,2165` 统一遵循 `PAPERFORGE_HOME`、优先 v2 `.paperforge` 布局、彻底移除 `parents[4]`/`pointer.json`/旧 Python 包回退，并透传 `figure_map` 至 `validate-note`/`validate-selected`；隔离 `python3 -I` 行为套件 **8/8 PASS**。 |
| **5** | **安全、外网与三轴预算** | SHA-256 强制校验、路径逃逸拦截、Hub `< 2 MB`、传播 `< 150 ms` | `[x]` | `crates/paperforge-daemon/src/mcp.rs` `is_safe_registered_skill_dir`；`paperforge/plugin/src/services/companion-bins.ts` 强制 official `github.com` `checksums.txt` SHA-256 校验与流式 `.tar.gz` 安全解压（防穿越/软链/`__pycache__`/`.pyc`）；`paperforge/skills/paperforge/scripts/pf_deep.py:65` `_validate_zotero_key` 拦截路径穿越与 Windows 保留名。 |
| **6** | **横向兄弟模块与全量技能资产对齐** | `paperforge/skills/paperforge/SKILL.md` 工具表与 `crates/paperforge-daemon/src/mcp.rs`、`atoms/`/`molecules/`/`workflows/`（36 份）+ `architecture-review/`（7 份）资产清单与 `skill-sync-all` 元数据 | `[x]` | `paperforge/skills/paperforge/SKILL.md` 与 `crates/paperforge-daemon/src/mcp.rs#mcp_tools_list` 16 工具对齐；`paperforge/skills/paperforge/{atoms,molecules,workflows}/` 与 `paperforge/skills/architecture-review/` 全部纳入版本追踪与全树哈希校验；联动 [BE-2026-009A](BE-2026-009A-daemon-ipc-transport-and-route-coverage.md) 修正 `crates/paperforge-daemon/src/kernel_router.rs` `skill-sync-all.requires_vault = false` 与 `tests/ipc_route_manifest.json` `skill sync-hub` 登记。 |

### 3.2 开环缺陷清单（本 RFC 归属）

- `[x]` **`GAP-PROTO-01`（P0 · Skill Hub 发布资产无消费端，纯 Zero-Python 装机 `skill sync-hub` 必败）**
  - **已闭环（Wave 2）**：`paperforge/plugin/src/services/companion-bins.ts` 新增 `skillsBundleDir()` 与 `ensureSkillsBundleDownloaded()`，拉取 `paperforge-skills-<tag>.tar.gz`、强制校验 `checksums.txt` SHA-256、安全流式解压并原子落盘 `<daemon_dir>/skills/paperforge`（附 `.skills-bundle-meta.json` 快速路径与 `SKILL_BUNDLE_NOT_DOWNLOADED` 错误码）；`paperforge/plugin/src/services/native-daemon.ts` 支持可选 `proxyUrl`。**验证**：`paperforge/plugin/tests/wave2-client-services-closed-loop.test.ts` PASS。

- `[x]` **`GAP-PROTO-02`（P0 · 插件升级永不刷新既有 Skill Hub + 签名漏算脚本与子目录 + 写回同步前旧签名）**
  - **已闭环（Wave 2）**：`paperforge/plugin/src/main.ts` 新增 `computeSkillTreeDigest`（覆盖 `paperforge/skills/paperforge/SKILL.md`、`scripts/`、`molecules/`、`atoms/`）、`mkdir+tmp+rename` 原子写签名；插件版本升级时即使 `hubBytes` 已存在仍刷新 Hub，源树缺失时回退调用 `ensureSkillsBundleDownloaded()`，并通过 `skillSyncAll()` 完成后重算签名落盘。**验证**：`paperforge/plugin/tests/wave2-settings-upgrade-closed-loop.test.ts` PASS。

- `[x]` **`GAP-PROTO-11`（P1 · Skills 同步子项：`skill-sync-all` / `skill sync-hub` 失败仍返 `rc=0` / `ok:true`）**
  - **已闭环（Wave 2）**：`crates/paperforge-daemon/src/kernel_router.rs:730-761,853-859` 与 `crates/paperforge-daemon/src/main.rs` 通过 `skill_sync_exit_code` 确保错误返回 `rc != 0`；`crates/paperforge-daemon/src/mcp.rs` `sync_skill_hub_with_paths` 上抛 `.skill-meta.json` 写错、返回 `PFResult` 信封（保留扁平兼容键）并在出错时退出 `1`（Daemon `cancel_job` 子项见 [BE-2026-009A](BE-2026-009A-daemon-ipc-transport-and-route-coverage.md)）。**验证**：`kernel_router::tests::skill_sync_exit_code_and_route_metadata` + 全量 Rust `325/325` PASS。

- `[x]` **`GAP-PROTO-12`（P1 · 零依赖 Skills 脚本违反 `PAPERFORGE_HOME` / v2 `.paperforge` 默认布局 / 原子写盘 / ADR-024 契约）**
  - **已闭环（Wave 2）**：
    1. `paperforge/skills/paperforge/scripts/pf_bootstrap.py:42,184` 与 `paperforge/skills/paperforge/scripts/pf_deep.py:133` 统一遵循 `PAPERFORGE_HOME`（默认 `~/.paperforge`）。
    2. `paperforge/skills/paperforge/scripts/pf_bootstrap.py:99,158` 与 `paperforge/skills/paperforge/scripts/pf_deep.py:133,156` 优先支持极简 v2 `.paperforge` vault（无需 `paperforge.json` 或旧 `System/`）。
    3. `paperforge/skills/paperforge/scripts/pf_bootstrap.py` 移除 `parents[4]`、`sys.path.insert` 与全部 ADR-024 残留 Python/`pointer.json` 回退；`L248,258,280` 改为 `sys.exit(1)`。
    4. `paperforge/skills/paperforge/scripts/pf_deep.py:65` 新增 `_validate_zotero_key` 与 `ocr_dir.relative_to` 越界防护；`L77,99` 原子写盘（0 处裸 `.write_text(`）；`L1877-1879,1949` 写前保留 `original_snapshots` 实现无损回滚；`L2134,2165` 透传 `figure_map` 至 `validate-selected`/`validate-note`；改用 `_safe_rglob_md`。
  - **验证**：`python3 -I` `--help` 冒烟 + 8/8 隔离行为测试 PASS。

---

## 四、内环：双层验收报告（Stage 3 · 实测回填）

| 门禁项 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| Skills 隔离脚本冒烟与行为测试 | `python3 -I paperforge/skills/paperforge/scripts/pf_deep.py --help && python3 -I paperforge/skills/paperforge/scripts/pf_bootstrap.py --help` + 8 项隔离行为回归 | `✅` | `--help` rc=0；隔离 `python3 -I` 行为套件 **8/8 PASS**（浅路径、`PAPERFORGE_HOME`、v2 vault、`sys.exit(1)`、无 ADR-024 回退、`zotero_key` 遍历拦截、非破坏性回滚、`figure_map` 表号、0 处裸 `.write_text(`） |
| 综合静态预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `✅` | 全量 RFC 同步收敛后闭环卫生、双向互链与预检门禁 PASS |
| Rust 全量 Daemon 测试 | `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `✅` | Wave 2 收口实测 **325/325 PASS**（含 `kernel_router::tests::skill_sync_exit_code_and_route_metadata` 与 `mcp::tests`） |
| 插件单测与类型检查 | `npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test` | `✅` | Wave 2 收口实测 **`tsc --noEmit` 0 errors**、**1,467/1,467 Vitest PASS**、**4/4 Chromium UI 混沌 PASS**（含 `paperforge/plugin/tests/wave2-client-services-closed-loop.test.ts` 与 `paperforge/plugin/tests/wave2-settings-upgrade-closed-loop.test.ts`） |
| IPC 静态路由覆盖门禁 | `node scripts/check_ipc_route_coverage.mjs` | `✅` | `[PASS] Static TS AST IPC route coverage: 87 CLI routes, 50 RPC ops, 2 job kinds — 100% registered.` |
| 真实 E2E 集成测试 | `python3 scripts/ci_real_e2e.py` | `[ ]` | 待隔离临时库 / 真机环境运行全链路校验 |

- **零源码机演练与真机待确认项**：
  - `[ ]` 全新零源码机端到端演练：无 git 仓、无 Python `paperforge` 包、自定义 `PAPERFORGE_HOME` 下验证 `paperforge-skills-<tag>.tar.gz` 下载、SHA-256 校验、`skill sync-hub`、版本升级自动刷新、`skill-sync-all` 定制保留与 `python3 -I` 实库运行（含 `validate-note --tables`）。

### 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实测锚点 / 盲区与处置说明 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `main.ts:3304` 启动检查带 `skillSyncDone` 标志；`companion-bins.ts:1910-2066` `ensureSkillsBundleDownloaded` 已加模块级单飞锁，且 `mcp.rs:851-965` `atomic_replace_dir` 已改用原子计数器 nonce 防并发撞名。 |
| **2. 异常 / 坏数据 / 代理 / 崩溃恢复** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `pf_deep.py:77,1877-1949` 与 `companion-bins.ts:2065-2078` 支持原子替换与失败回滚；`main.ts:3414-3427` 升级始终校验下载新版 tarball、`mcp.rs:851-965,1765-1772,1966-1968` 坏 `agent-installs.json` Fail-Closed、`companion-bins.ts:1910-2066` 显式 `proxyUrl` 绕过 `fetchBuffer`。 |
| **3. Windows 平台特性与句柄锁** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `companion-bins.ts:2062-2074` 已改用 `renamePathWithRetry`，`pf_deep.py:39-73` 拦截 Windows 保留名；Rust 侧 `mcp.rs:851-965` `atomic_replace_dir` 已补齐 4× 重试退避抵抗 Defender 瞬时句柄锁。 |
| **4. 规模 / 内存 / 性能边界** | ✅ 已闭环 | 流式 `.tar.gz` 解压与单文件/总体积硬顶（`companion-bins.ts:1800-1808`），整树 `<2 MB`，10 副本同步 `<150 ms`，签名短路 0 RPC。 |
| **5. UX / CJK / IME / 窄窗 / 焦点 / 诚实文案** | ✅ 已闭环 | 诚实错误上报：`skill_sync_exit_code` 非零退出、`PFResult` 信封 + `SKILL_BUNDLE_NOT_DOWNLOADED` / `CHECKSUM_FAILED` / `EXTRACT_FAILED` 分流，49 份技能资产（含 20 份中文图表判读原子）UTF-8 无损流式同步。 |
| **6. 安全 / 凭据卫生 / 供应链完整性** | ✅ 已闭环 | 官方 `github.com` `checksums.txt` fail-closed、`extractSkillsBundleTarGz`（`companion-bins.ts:1780-1816`）防 tar-slip/软链/`__pycache__`、`mcp.rs:795-830` `is_safe_registered_skill_dir` 拒越界与外部软链、`pf_deep.py:65` `_validate_zotero_key` 防目录穿越。 |

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 拆分立项（原子化活 RFC） | 从原全量规范 2026-12-29 Wave 1 审计归档快照 拆出独立零依赖 Skills Hub 与分发部署 RFC | 归属 `GAP-PROTO-01`、`GAP-PROTO-02`、`GAP-PROTO-11`（Skills 同步子项）、`GAP-PROTO-12`，保留全部源码与发布脚本行号锚点 | 已登记 `python3 -I` 冒烟基线与零源码机端到端验收清单 | `8dc0a378`（`22bea4ea`） |
| 2026-12-29 | `v1.1-wave2` | Wave 2 闭环同步（转 `verifying`） | 关闭全部 4 项归属缺陷（`GAP-PROTO-01/02/11/12`）并升级状态至 `verifying` | 补齐 Release tarball 下载校验消费者（`paperforge/plugin/src/services/companion-bins.ts`）、全树摘要 + 升级自动刷新 + 原子签名、`skill_sync_exit_code` 非零退出码 + `PFResult`、`paperforge/skills/paperforge/scripts/pf_bootstrap.py`/`paperforge/skills/paperforge/scripts/pf_deep.py` `PAPERFORGE_HOME`/v2 vault/原子写盘/无损回滚与 ADR-024 清理 | `python3 -I` **8/8**、Rust **325/325**、Vitest **1,467/1,467**、IPC **87 CLI / 50 RPC / 2 job** PASS；全新零源码机实网演练保持待签收 | `22bea4ea` |
| 2026-12-30 | `v1.2-loop2` | Loop 2 源码深审与 6 维盲区盘点 | 补齐「§0 闭环状态总览」与「6 维边缘场景审查清单」，深查升级刷新、目录替换与坏配置容错 | 发现 2 项独立 P1 盲区：① `main.ts:3400-3405` 升级时因旧 `bundleDir/SKILL.md` 存在跳过新版下载；② `mcp.rs:856-903` `atomic_replace_dir` 裸 `fs::rename` 缺 Windows 重试 + `read_agent_installs_file` 坏 JSON 静默清空；并同步关联 `companion-bins.ts` 单飞锁/代理覆盖项 | 已全部于 `v1.3-loop2-closed` 修复并单测覆盖 | `22bea4ea` |
| 2026-12-30 | `v1.3-loop2-closed` | Loop 2 盲区修复闭环 | 关闭 3 项 Skills 分发与目录原子替换 P1 盲区 | `main.ts:3414-3427` 升级始终走 `ensureSkillsBundleDownloaded`、`companion-bins.ts:1910-2066` 补单飞锁与 `proxyUrl` 优先、`mcp.rs:851-965,1765-1772,1966-1968` 补原子计数器 nonce + 4× 重试与坏 JSON Fail-Closed | `python3 -I` **8/8** + Rust Daemon **336/336** + Reconstruct **18/18** + Vitest **112 文件 / 1,471** + Preflight **12/12** + IPC **87 CLI / 58 RPC / 2 job** 全绿 | `working-tree` |
