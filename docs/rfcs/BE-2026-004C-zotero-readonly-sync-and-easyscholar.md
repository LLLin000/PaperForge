---
rfc_id: BE-2026-004C-zotero-readonly-sync-and-easyscholar
title: "Zotero 只读同步可取消流水线与 EasyScholar 4 层防封禁治理"
type: backend
tier: T2
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-30
target_version: "2.1.14"
pr_or_commit: "229b67f9"
related_rfcs:
  - XC-2026-003-storage-locks-atomic-io-recovery
  - XC-2026-004-daemon-dispatch-cancel-lifecycle
  - XC-2026-007-human-sovereign-notes-and-zotero-boundary
  - BE-2026-009A-daemon-ipc-transport-and-route-coverage
  - FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm
  - FS-2026-007A-lossless-sidecar-annotations-and-margin-rail
contracts:
  - "PBC-ZOTERO-SYNC-INBOX"
  - "PBC-EASYSCHOLAR-ANTIBAN"
  - "LIB-001"
  - "LIB-002"
  - "LIB-003"
  - "LIB-005"
---

# [BE] Zotero 只读同步可取消流水线与 EasyScholar 4 层防封禁治理 活 RFC 与闭环设计文档

```yaml rfc-status
module: "文献库与整理"
ceo_summary: "已通过 SCH-004 学术保真深审：预印本与正刊强制隔离且不挂虚假期刊 IF，EasyScholar 指标携带数据年份与来源。"
stage: ci_green
owned_paths:
  - "crates/paperforge-daemon/src/sync_ops.rs"
  - "crates/paperforge-daemon/src/journal_metrics.rs"
  - "crates/paperforge-daemon/src/index_ops.rs"
release_gates:
  cuj_e2e: ["CUJ-02"]
  perf_budget: "只读在线备份不抢 Zotero 锁；7d 负缓存防封"
  upgrade_compat: "严格遵循 domain_mode 防嵌套目录再生"
  rollback_safe: true
rings:
  outer: done
  middle: done
  l1: done
  l2: pending
rigor:
  six_dim: done
  domain: done
open_gaps: 0
ceo_decisions: []
verified_commit: "e970df98"
```

> **使用说明**：本 RFC 聚焦纯后端的 **Zotero 只读同步可取消流水线与 EasyScholar `.cc` 4 层防封禁治理**（T2），派生自 2026-12-29 Wave 1 审计归档快照。
> 存储锁/原子 IO、Daemon 调度与协作取消、以及 Zotero 只读边界直接引用 [XC-2026-003-storage-locks-atomic-io-recovery.md](XC-2026-003-storage-locks-atomic-io-recovery.md)、[XC-2026-004-daemon-dispatch-cancel-lifecycle.md](XC-2026-004-daemon-dispatch-cancel-lifecycle.md) 与 [XC-2026-007-human-sovereign-notes-and-zotero-boundary.md](XC-2026-007-human-sovereign-notes-and-zotero-boundary.md)，本文不重复定义共享机制。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)，架构底线见 [AGENTS.md](../../AGENTS.md)。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - 纯 Rust Zotero 只读同步与协作取消（`GAP-BASE-06/07` 清零）：`ZoteroSyncSession` / `capture_zotero_backup_snapshot`（`SQLITE_OPEN_READ_ONLY` + 有界在线备份规避 Windows WAL `ERROR_LOCK_VIOLATION`，`native_engines.rs:64-295`）、全程检查点 `cancel_flag`（`sync_ops.rs:1315-1865`）、明确 `SYNC_BBT_UNSUPPORTED`/`SYNC_PRUNE_UNSUPPORTED`、去除二次 bump 保精确 `changed_keys`（`sync_ops.rs:1875`）。
  - EasyScholar 4 层防封治理（`GAP-BASE-11` 清零）：`inmem_hits` 90d TTL、SQLite 90d 命中 / 7d 空命中负缓存、`local_only` 隔离于 `inmem_miss_offline` 不污染网络负缓存、先查 `4000ms` 截止再计 `25` 期刊配额、`429/403`/3 错 `15m` 熔断、超范围文献 `allow_journal_network = false` 零配额消耗（`journal_metrics.rs:640-828, 1120-1305`、`sync_ops.rs:1639-1655`）。
  - 自动化验证：Rust Daemon **336/336** & Reconstruct **18/18**（含 `sync_ops` 与 `journal_metrics` 全绿）、Vitest **112 文件 / 1,471**、Chromium UI Chaos `4/4`、`preflight.py` **12/12 PASS**、IPC **87 CLI / 58 RPC / 2 job**。
- **✅ Loop 2 源码深审发现与修复闭环（2 项已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **P1 EasyScholar 内存负缓存 `inmem_miss_network` 补齐 7 天 TTL**（`crates/paperforge-daemon/src/journal_metrics.rs:126-130, 833-887, 1252-1370`）：已将 `inmem_miss_network` 从裸 `HashSet` 改造为 `HashMap<(String, String), f64>` 并按 `MISS_CACHE_TTL_SECONDS` 校验过期，常驻 Daemon 超过 7 天后自动恢复外网复查。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **P1 全量同步删除文献时将已删 `zotero_key` 记入 `changed_keys`**（`crates/paperforge-daemon/src/sync_ops.rs:1738-1748`）：全量同步分支现已把 `existing_map \ seen_keys` 精确并入 `changed_keys`，与选择性同步语义 100% 对齐。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - **真机物理验收项**：
    - `[ ]` 在真实 Windows + 600+ 篇 Zotero 活跃写入（WAL 开启）真实库下抽检：同步中途取消无幽灵写库、无 `ERROR_LOCK_VIOLATION` 失败、EasyScholar 配额与熔断在弱网下平滑降级且不拖慢同步主体。
  - **有意不做（Non-Goals / 延后边界）**：
    - 严禁反向写入 Zotero SQLite（始终只读，遵守 `XC-2026-007`）；不支持 `bbt` 与 `--prune`（显式结构化报错拒绝）；`org_*` 整理表与 `PF-INBOX` 状态机细节归属 `FS-2026-004B`。

---

## 一、背景、目标与单一职责边界（Stage 0）

### 1.1 问题背景与核心收益
- **问题/痛点**：
  1. 同步任务未接入 `cancel_flag`，120s 超时后后台线程继续写库引发竞态；`bbt`/`--prune` 选项曾笼统返回 `SYNC_UNAVAILABLE` 硬失败；`crates/paperforge-daemon/src/sync_ops.rs` 与 `crates/paperforge-daemon/src/supervisor.rs` 双重调用 `bump_vault_state_seq` 抹掉了精确的 `changed_keys`；
  2. EasyScholar 指标查询中 `local_only` 模式污染内存负缓存 `inmem_miss` 直至重启、`inmem_hits` 缺少 90 天 TTL、超出 4000ms 时间预算后仍虚计配额，且超范围文献白烧外网配额。
- **可量化目标**：
  - Sync 协作取消实时生效，杜绝超时后幽灵写库；单次 `bump_vault_state_seq` 100% 保留精确 `changed_keys`；
  - EasyScholar 严格遵守 **90 天命中 / 7 天空命中负缓存（仅 `api_code == 200`）+ `0.35s` 节流 + 单次 `25` 期刊 & `4000ms` 预算 + `429/403`/3 错 `15m` 熔断**。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope**：
  - `crates/paperforge-daemon/src/native_engines.rs`（`env_or_auto_detect_zotero_data_dir`、`capture_zotero_backup_snapshot`、`ZoteroSyncSession`、`with_zotero_sqlite_readonly`、`handle_native_zotero_discover`、`handle_native_zotero_collections`、`handle_native_ground_quote`）；
  - `crates/paperforge-daemon/src/sync_ops.rs`（只读/有界在线备份读 Zotero、接入 `cancel_flag`、明确 `SYNC_BBT_UNSUPPORTED`/`SYNC_PRUNE_UNSUPPORTED`、去除二次 `bump_vault_state_seq`、超范围跳过 EasyScholar 网络配额）；
  - `crates/paperforge-daemon/src/supervisor.rs`（`try_handle_sync_cli_with_progress_and_cancel` 调度与取消通道接线）；
  - `crates/paperforge-daemon/src/journal_metrics.rs`（隔离 `local_only` 负缓存、90d TTL、先查 4000ms 预算再计配额）；
  - 同步后下游动作桥接参考：`paperforge/plugin/src/services/next-actions-{types,orchestrator,bridge}.ts`（`orchestrateFromSync` / `orchestrateNextActions`，与 [FS-2026-007A](FS-2026-007A-lossless-sidecar-annotations-and-margin-rail.md) 协同）。
- **Non-Goals**：
  - `org_*` 整理表、`base-snapshot` 锁/缓存与 `PF-INBOX` 状态机细节归属 [FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm.md](FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm.md)；
  - 不在 Obsidian 或 Daemon 侧反向写入 Zotero SQLite（始终只读）。
- **零 Python 与伴随仓边界（ADR-024）**：全程纯 Rust 同步与指标查询，不引入任何 Python 运行时依赖或已退役 `index` 路径。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-003-storage-locks-atomic-io-recovery.md](XC-2026-003-storage-locks-atomic-io-recovery.md)：原子更新 `formal-library` 与 `paperforge.db`；
  - [XC-2026-004-daemon-dispatch-cancel-lifecycle.md](XC-2026-004-daemon-dispatch-cancel-lifecycle.md)：`job.submit ("sync")` 异步任务与 `cancel_flag` 协作取消；
  - [XC-2026-007-human-sovereign-notes-and-zotero-boundary.md](XC-2026-007-human-sovereign-notes-and-zotero-boundary.md)：Zotero 数据库只读边界。

---

## 二、外环：数据流、状态机与容错闭环设计（Stage 1 · 开工前冻结）

### 2.1 执行流水线与阶段不变量（Invariants）
- `job.submit ("sync")` → `supervisor::try_handle_sync_cli_with_progress_and_cancel` → `单次只读/有界在线备份读 Zotero SQLite` → `对账 PF-INBOX（委托 FS-2026-004B）` → `EasyScholar 4 层防封指标补全（仅同步范围内文献）` → `原子更新 formal-library + paperforge.db` → `清理已删文献孤儿 org_memberships（委托 index_ops）` → `单次 bump_vault_state_seq（保留精确 changed_keys）` → `task.updated`。
- **不变量**：
  - 全程仅调用一次 `bump_vault_state_seq`，严禁 `sync_ops` 与 `supervisor` 双重递增抹掉 `changed_keys`；
  - `bbt` / `--prune` 显式返回 `SYNC_BBT_UNSUPPORTED` / `SYNC_PRUNE_UNSUPPORTED`，不伪装为 `SYNC_UNAVAILABLE`；
  - `local_only` 模式绝不写入 `inmem_miss` 网络负缓存，超范围文献绝不扣减 EasyScholar 网络配额。

### 2.2 全状态 × 异常与取消恢复矩阵
| 场景 | 触发条件 | 恢复与不变量约束 |
| :--- | :--- | :--- |
| 正常完成 | Zotero 可读且未取消 | 原子落盘、清理孤儿 `org_memberships`、单次 bump 携带精确 `changed_keys` |
| 协作取消 | 用户取消或任务超时置位 `cancel_flag` | `sync_ops` 在安全检查点立即中止，绝不继续写库制造竞态（遵守 `XC-2026-004`） |
| 不支持的选项 | 传入 `bbt` 或 `--prune` | 立即返回结构化错误码 `SYNC_BBT_UNSUPPORTED` / `SYNC_PRUNE_UNSUPPORTED` |
| EasyScholar 限流 / 超时 | `429` / `403` / 连续 3 错或超出 `4000ms` 预算 | 触发 `15m` 熔断或立即停止本次网络查询；先校验 4000ms 截止时间再计配额，不拖垮同步主体 |
| 进程崩溃 / 幂等重跑 | 上次中断 | 原子写保证磁盘一致，下次同步幂等重跑 |

### 2.3 存储、Schema、安全与三轴量化预算（AGENTS Design Rule 4）
- **磁盘存储 / 原子持久化 / 锁顺序**：只读/有界在线备份读 Zotero；原子更新 `formal-library` 与 `paperforge.db`（遵守 `XC-2026-003` 与 `XC-2026-007`）。
- **内存与性能预算**：单次同步最多读取 Zotero SQLite 1 次；EasyScholar 单次最多 `25` 期刊、总时间预算 `4000ms`。
- **外网治理与凭据安全**：90 天命中（含 `inmem_hits` 内存 TTL）/ 7 天空命中负缓存（仅 `api_code == 200`）/ `0.35s` 节流 / `429/403` 或 3 错 `15m` 熔断；`local_only` 严格隔离；超范围文献零配额消耗。

---

## 三、中环：后端闭环实时落地台账（Stage 2 · 实时同步）

| # | 后端闭环维度 | 关键核验点 | 状态 | 源码落地锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **1** | **核心流水线与不变量** | 单次 `bump_vault_state_seq` 保精确 `changed_keys`；同步后触发孤儿 `org_memberships` 清理 | `[x]` | **GAP-BASE-06/07（同步联动）已清零**：`crates/paperforge-daemon/src/sync_ops.rs:1305-1820`（去除原 `1793` 二次 bump）；孤儿清理协同 `crates/paperforge-daemon/src/index_ops.rs:1861-1968,2163-2299`（详归 `FS-2026-004B`） |
| **2** | **错误码与结构化协议** | `bbt`/`--prune` 明确返回 `SYNC_BBT_UNSUPPORTED` / `SYNC_PRUNE_UNSUPPORTED`，零 `unwrap()` 崩进程 | `[x]` | **GAP-BASE-06（错误码子项）已清零**：`crates/paperforge-daemon/src/sync_ops.rs:1305-1820` + `crates/paperforge-daemon/src/supervisor.rs:2650-2776`（修复原 `crates/paperforge-daemon/src/sync_ops.rs:1284` 与 `crates/paperforge-daemon/src/supervisor.rs:4603-4606`） |
| **3** | **原子持久化、原生 Zotero 引擎与锁安全** | 单次只读/有界在线备份读 Zotero（`ZoteroSyncSession` / `capture_zotero_backup_snapshot`），原子写盘不损坏库文件 | `[x]` | `crates/paperforge-daemon/src/native_engines.rs#capture_zotero_backup_snapshot` / `#ZoteroSyncSession` / `#with_zotero_sqlite_readonly` / `#handle_native_zotero_discover` / `#handle_native_zotero_collections` / `#handle_native_ground_quote`、`crates/paperforge-daemon/src/sync_ops.rs`（遵守 `XC-2026-003` / `XC-2026-007`） |
| **4** | **调度与协作取消** | `supervisor` 与 `sync_ops` 全程接线 `cancel_flag`，超时取消后无幽灵写库 | `[x]` | **GAP-BASE-06（取消子项）已清零**：`crates/paperforge-daemon/src/supervisor.rs:2650-2776` 接入 `try_handle_sync_cli_with_progress_and_cancel`（修复原 `2585-2649` 无 `cancel_flag` 竞态） |
| **5** | **安全、外网与三轴预算** | `local_only` 不污染 `inmem_miss`；`inmem_hits` 强制 90d TTL；先查 4000ms 截止再计配额；超范围不烧网络配额 | `[x]` | **GAP-BASE-11 已清零**：`crates/paperforge-daemon/src/journal_metrics.rs:126-130,653-828,1137-1305` + `crates/paperforge-daemon/src/sync_ops.rs:1639-1655`（修复原 `crates/paperforge-daemon/src/journal_metrics.rs:775-803,976,1112,1269-1273` 与 `crates/paperforge-daemon/src/sync_ops.rs:1646`） |
| **6** | **横向兄弟模块对齐** | 与 `FS-2026-004B` `org_ops` / `index_ops` / `query_ops` 对账无回归 | `[x]` | Rust `sync_ops` 13 + `journal_metrics` 14 全绿 |

---

## 四、内环：双层验收报告（Stage 3 · 实测回填）

| 门禁项 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合静态预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[x]` | `9/9 passed`（Wave 1 `229b67f9`） |
| Rust Clippy & 全量 Daemon 测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[x]` | **312/312 passed**（Wave 1 基线；Wave 2 收口 325/325）（含 `sync_ops` 13、`journal_metrics` 14、`org_ops` 11、`query_ops` 16、`index_ops` 6 全绿） |
| 前端回归基准（Wave 1 全仓） | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[x]` | **107/107 文件，1,427/1,427 用例通过**（Wave 1 基线；Wave 2 收口 1,467/1,467） |
| 真实 Chromium 混沌套件（Wave 1 全仓） | `python3 scripts/dev/run_all_ui_chaos.py` | `[x]` | **4/4 Chromium Chaos 套件通过** |

- **真机/外网待确认项**：在真实 Windows + 600+ 篇 Zotero 真实库下抽检：同步中途取消无残留写库、EasyScholar 配额与熔断在弱网下平滑降级。

### 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 核验结论与源码锚点 / 处置说明 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `sync_ops.rs` 在 9 处关键检查点轮询 `cancel_flag` 并持 `formal-library.json.lock`；`journal_metrics.rs` 写入 `paperforge.db` 持 `paperforge.db.write.lock`；`sync_ops.rs:1738-1748` 已在全量同步删除分支补推 `changed_keys`。 |
| **2. 异常 / 脏数据 / 网络 / 429 / 崩溃恢复** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | 选择性同步全库探测失败时 fail-safe 保留已追踪文献不误删；EasyScholar 遇 `429/403`/连续 3 错触发 15m 熔断且先检 4s 截止再扣配额；`journal_metrics.rs:126-130, 833-887, 1252-1370` 已将 `inmem_miss_network` 升级为带 `MISS_CACHE_TTL_SECONDS` 过期的 `HashMap`。 |
| **3. Windows 平台陷阱** | `🧪 待真机验` | `capture_zotero_backup_snapshot` 采用 SQLite Online Backup API 绝不直接复制 `-shm`，规避 Windows `ERROR_LOCK_VIOLATION`（os error 33），且有 `PF_ZOTERO_BACKUP_TIMEOUT_MS`（8s）上限与错误路径自动删临时目录（`native_engines.rs:64-150`）；真实大库 WAL 并发写待真机验收。 |
| **4. 规模 / 内存 / 性能边界** | `✅ 已闭环` | `ZoteroSyncSession` 单次同步最多捕获 1 份快照复用 3 次查询（`native_engines.rs:155-230`）；EasyScholar 单次最多 `25` 期刊、`4000ms` 预算，超范围文献零外网配额；元数据本地 ONNX 嵌入拆至后台线程 fail-soft 不阻塞同步（`sync_ops.rs:1857-1862`）。 |
| **5. UX / CJK / 窄视口 / 空态 / 诚实文案** | `✅ 已闭环` | 纯后端流水线按 5 阶段发射真实进度 `read_zotero → sync_notes → build_index → reconcile → done`；`bbt`/`--prune` 与 `ZOTERO_NOT_FOUND` 返回明确结构化错误码与可执行建议；`norm_journal_name` 支持 Unicode 期刊名规整。 |
| **6. 安全 / 凭据 / 权限 / 主权边界** | `✅ 已闭环` | `zotero.sqlite` 全程强制 `SQLITE_OPEN_READ_ONLY`（`native_engines.rs:82, 281`）；仅在笔记缺失时创建 stub，已有笔记仅外科手术式更新 frontmatter 期刊指标绝不覆写用户正文（`sync_ops.rs:1596-1615`）；EasyScholar Secret 经 `auth_ops::read_secret` 读取不落明文。 |

### 学术保真 × UX 耦合契约

#### 1. 引用公理清单
| 公理 | 适用条款 | 本组件落位 |
| :--- | :--- | :--- |
| `SCH-004` | `2` 预印本与同行评议正刊隔离 / `3` 外部指标带年份与来源 | `sync_ops.rs` `classify_publication_status` + `journal_metrics.rs` `impact_factor_year` |
| `SCH-005` | `1` Zotero 库只读与用户笔记正文零污染 | `SQLITE_OPEN_READ_ONLY` + 外科式 Frontmatter 更新 |

#### 2. 证据 / 字段溯源矩阵
| 输出字段 | 含义 | 来源 / 规则 |
| :--- | :--- | :--- |
| `publication_status` | `"preprint"` / `"peer_reviewed"` | 按 Zotero `itemType`、预印本 DOI 前缀（`10.1101/`、`10.48550/arxiv.` 等）与预印本来源名判定 |
| `impact_factor_source` | 指标来源（如 `"jcr"` / `"extra"` / `"zotero_plugin"`） | `easyscholar_miss` 负缓存永不泄漏给调用方 |
| `impact_factor_year` | 指标数据年份（4 位年份字符串） | EasyScholar 优先取 `sciif_year`/`year`/`data_year`，缺失回退获取时间戳 UTC 年份；本地未标年份留空 |

#### 3. 保真底线与不确定态诚实表达
| 不确定 / 边界态 | 后端契约 | 下游表达 |
| :--- | :--- | :--- |
| 预印本条目（bioRxiv/medRxiv/arXiv 等） | `publication_status = "preprint"`，跳过指标查询，`impact_factor = ""` | 不展示虚假期刊影响因子，不浪费 EasyScholar 配额 |
| EasyScholar 限流 / 离线 | 熔断/负缓存按 TTL 降级，不报错中断同步 | 保持既有缓存或诚实留空 |

#### 4. 身份归一化与禁静默覆写表
| 场景 | 允许自动操作 | 禁止行为 |
| :--- | :--- | :--- |
| 预印本带旧 `extra` IF | 强制隔离跳过 IF 写入 | 禁止将预印本伪装为带 IF 的正刊论文 |
| 正刊指标更新 | 仅更新顶层 `impact_factor`/`impact_factor_source`/`journal_partition` | 禁止覆写用户 `.md` 正文与反向写入 Zotero SQLite |

#### 5. 黄金论文样本手检演练 & L1 夹具锚点
| 样本场景 | 预期检查值 | 对应 L1 黄金测试 |
| :--- | :--- | :--- |
| EasyScholar 返回显式 `year: 2025` 与缺省年份 | `impact_factor=="12.5"`、`source=="jcr"`、`year` 分别为 `"2025"` 与 `"2026"` | `journal_metrics::tests::test_sch004_easyscholar_metric_carries_year_and_source` |
| 同库含 bioRxiv 预印本（`extra` 带 `"9.9"`）与 `Radiology` 正刊（`"12.1"`） | 预印本 `publication_status=="preprint"` 且 `impact_factor==""`；正刊 `peer_reviewed` 且 `impact_factor=="12.1"` | `sync_ops::tests::test_sch004_preprint_isolated_from_peer_reviewed_and_never_assigned_if` |

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 初建审计基线 | 反向审计 Zotero 同步调度取消与 EasyScholar 4 层防封禁 | 定位 `GAP-BASE-06`（Sync 无 `cancel_flag`、`bbt`/`--prune` 错误码、双 bump 丢 `changed_keys`）、`GAP-BASE-11`（`local_only` 污染负缓存、无 90d TTL、4s 预算虚计、超范围烧配额） | 登记至 2026-12-29 Wave 1 审计归档快照 | `8dc0a378` |
| 2026-12-29 | `v1.1-wave1` | 原子化拆分 & 闭环清零 | 从 Base 整理 Spec 拆出纯后端同步与 EasyScholar 治理 RFC 并完成 Wave 1 闭环修复 | 修复 `crates/paperforge-daemon/src/sync_ops.rs`、`crates/paperforge-daemon/src/supervisor.rs`、`crates/paperforge-daemon/src/journal_metrics.rs` | Rust 312/312 + Vitest 1,427/1,427 + Chromium Chaos 4/4 | `229b67f9` |
| 2026-12-30 | `v1.2-loop2` | Loop 2 六维源码深审 | 逐行复核 `native_engines.rs`、`sync_ops.rs`、`journal_metrics.rs` 的锁安全、TTL 与增量键语义 | 定位 2 项 P1 盲区（`journal_metrics.rs:126-130` `inmem_miss_network` 无 7d TTL、`sync_ops.rs:1572-1670` 全量同步删文献漏推 `changed_keys`）并补齐 §0 与 6 维矩阵 | 已全部于 `v1.3-loop2-closed` 修复并单测覆盖 | `22bea4ea` |
| 2026-12-30 | `v1.3-loop2-closed` | Loop 2 盲区修复闭环 | 关闭 2 项 P1 盲区并补齐单测 | `journal_metrics.rs:126-130,833-887,1252-1370` 升级 `inmem_miss_network` 为 7d TTL `HashMap`；`sync_ops.rs:1738-1748` 全量删除并入 `changed_keys` | Rust Daemon **336/336** + Reconstruct **18/18** + Vitest **112 文件 / 1,471** + Preflight **12/12** + IPC **87 CLI / 58 RPC / 2 job** 全绿 | `working-tree` |
| 2026-12-30 | `v1.4-sch004-batch3` | 学术保真 `SCH-004` 深审闭环 | 新增 `publication_status` 预印本隔离（跳过 IF 与外网配额）及 `impact_factor_year` 数据年份溯源 | `journal_metrics.rs` + `sync_ops.rs`；回填 5 表耦合契约并升 `rigor.domain: done` | 新增 2 条 Rust 黄金测试并全套门禁复核通过 | `working-tree` |
