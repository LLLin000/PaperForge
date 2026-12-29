---
rfc_id: BE-2026-004C-zotero-readonly-sync-and-easyscholar
title: "Zotero 只读同步可取消流水线与 EasyScholar 4 层防封禁治理"
type: backend
tier: T2
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "229b67f9"
related_rfcs:
  - XC-2026-003-storage-locks-atomic-io-recovery
  - XC-2026-004-daemon-dispatch-cancel-lifecycle
  - XC-2026-007-human-sovereign-notes-and-zotero-boundary
  - FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm
contracts:
  - "PBC-ZOTERO-SYNC-INBOX"
  - "PBC-EASYSCHOLAR-ANTIBAN"
---

# [BE] Zotero 只读同步可取消流水线与 EasyScholar 4 层防封禁治理 活 RFC 与闭环设计文档

> **使用说明**：本 RFC 聚焦纯后端的 **Zotero 只读同步可取消流水线与 EasyScholar `.cc` 4 层防封禁治理**（T2），派生自 `PF-20261229-fs-base-organizer-zotero-sync.md`。
> 存储锁/原子 IO、Daemon 调度与协作取消、以及 Zotero 只读边界直接引用 [XC-2026-003-storage-locks-atomic-io-recovery.md](XC-2026-003-storage-locks-atomic-io-recovery.md)、[XC-2026-004-daemon-dispatch-cancel-lifecycle.md](XC-2026-004-daemon-dispatch-cancel-lifecycle.md) 与 [XC-2026-007-human-sovereign-notes-and-zotero-boundary.md](XC-2026-007-human-sovereign-notes-and-zotero-boundary.md)，本文不重复定义共享机制。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)，架构底线见 [AGENTS.md](../../AGENTS.md)。

---

## 一、背景、目标与单一职责边界（Stage 0）

### 1.1 问题背景与核心收益
- **问题/痛点**：
  1. 同步任务未接入 `cancel_flag`，120s 超时后后台线程继续写库引发竞态；`bbt`/`--prune` 选项曾笼统返回 `SYNC_UNAVAILABLE` 硬失败；`sync_ops.rs` 与 `supervisor.rs` 双重调用 `bump_vault_state_seq` 抹掉了精确的 `changed_keys`；
  2. EasyScholar 指标查询中 `local_only` 模式污染内存负缓存 `inmem_miss` 直至重启、`inmem_hits` 缺少 90 天 TTL、超出 4000ms 时间预算后仍虚计配额，且超范围文献白烧外网配额。
- **可量化目标**：
  - Sync 协作取消实时生效，杜绝超时后幽灵写库；单次 `bump_vault_state_seq` 100% 保留精确 `changed_keys`；
  - EasyScholar 严格遵守 **90 天命中 / 7 天空命中负缓存（仅 `api_code == 200`）+ `0.35s` 节流 + 单次 `25` 期刊 & `4000ms` 预算 + `429/403`/3 错 `15m` 熔断**。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope**：
  - `crates/paperforge-daemon/src/sync_ops.rs`（只读/有界在线备份读 Zotero、接入 `cancel_flag`、明确 `SYNC_BBT_UNSUPPORTED`/`SYNC_PRUNE_UNSUPPORTED`、去除二次 `bump_vault_state_seq`、超范围跳过 EasyScholar 网络配额）；
  - `crates/paperforge-daemon/src/supervisor.rs`（`try_handle_sync_cli_with_progress_and_cancel` 调度与取消通道接线）；
  - `crates/paperforge-daemon/src/journal_metrics.rs`（隔离 `local_only` 负缓存、90d TTL、先查 4000ms 预算再计配额）。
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
| **1** | **核心流水线与不变量** | 单次 `bump_vault_state_seq` 保精确 `changed_keys`；同步后触发孤儿 `org_memberships` 清理 | `[x]` | **GAP-BASE-06/07（同步联动）已清零**：`crates/paperforge-daemon/src/sync_ops.rs:1305-1820`（去除原 `1793` 二次 bump）；孤儿清理协同 `index_ops.rs:1861-1968,2163-2299`（详归 `FS-2026-004B`） |
| **2** | **错误码与结构化协议** | `bbt`/`--prune` 明确返回 `SYNC_BBT_UNSUPPORTED` / `SYNC_PRUNE_UNSUPPORTED`，零 `unwrap()` 崩进程 | `[x]` | **GAP-BASE-06（错误码子项）已清零**：`crates/paperforge-daemon/src/sync_ops.rs:1305-1820` + `supervisor.rs:2650-2776`（修复原 `sync_ops.rs:1284` 与 `supervisor.rs:4603-4606`） |
| **3** | **原子持久化与锁安全** | 单次只读/有界在线备份读 Zotero，原子写盘不损坏库文件 | `[x]` | `crates/paperforge-daemon/src/sync_ops.rs:1305-1820`（遵守 `XC-2026-003` / `XC-2026-007`） |
| **4** | **调度与协作取消** | `supervisor` 与 `sync_ops` 全程接线 `cancel_flag`，超时取消后无幽灵写库 | `[x]` | **GAP-BASE-06（取消子项）已清零**：`crates/paperforge-daemon/src/supervisor.rs:2650-2776` 接入 `try_handle_sync_cli_with_progress_and_cancel`（修复原 `2585-2649` 无 `cancel_flag` 竞态） |
| **5** | **安全、外网与三轴预算** | `local_only` 不污染 `inmem_miss`；`inmem_hits` 强制 90d TTL；先查 4000ms 截止再计配额；超范围不烧网络配额 | `[x]` | **GAP-BASE-11 已清零**：`crates/paperforge-daemon/src/journal_metrics.rs:126-130,653-828,1137-1305` + `crates/paperforge-daemon/src/sync_ops.rs:1639-1655`（修复原 `journal_metrics.rs:775-803,976,1112,1269-1273` 与 `sync_ops.rs:1646`） |
| **6** | **横向兄弟模块对齐** | 与 `FS-2026-004B` `org_ops` / `index_ops` / `query_ops` 对账无回归 | `[x]` | Rust `sync_ops` 13 + `journal_metrics` 14 全绿 |

---

## 四、内环：双层验收报告（Stage 3 · 实测回填）

| 门禁项 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合静态预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[x]` | `9/9 passed`（Wave 1 `229b67f9`） |
| Rust Clippy & 全量 Daemon 测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[x]` | **312/312 passed**（含 `sync_ops` 13、`journal_metrics` 14、`org_ops` 11、`query_ops` 16、`index_ops` 6 全绿） |
| 前端回归基准（Wave 1 全仓） | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[x]` | **107/107 文件，1,427/1,427 用例通过** |
| 真实 Chromium 混沌套件（Wave 1 全仓） | `python3 scripts/dev/run_all_ui_chaos.py` | `[x]` | **4/4 Chromium Chaos 套件通过** |

- **真机/外网待确认项**：在真实 Windows + 600+ 篇 Zotero 真实库下抽检：同步中途取消无残留写库、EasyScholar 配额与熔断在弱网下平滑降级。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 初建审计基线 | 反向审计 Zotero 同步调度取消与 EasyScholar 4 层防封禁 | 定位 `GAP-BASE-06`（Sync 无 `cancel_flag`、`bbt`/`--prune` 错误码、双 bump 丢 `changed_keys`）、`GAP-BASE-11`（`local_only` 污染负缓存、无 90d TTL、4s 预算虚计、超范围烧配额） | 登记至 `PF-20261229-fs-base-organizer-zotero-sync.md` | `8dc0a378` |
| 2026-12-29 | `v1.1-wave1` | 原子化拆分 & 闭环清零 | 从 Base 整理 Spec 拆出纯后端同步与 EasyScholar 治理 RFC 并完成 Wave 1 闭环修复 | 修复 `sync_ops.rs`、`supervisor.rs`、`journal_metrics.rs` | Rust 312/312 + Vitest 1,427/1,427 + Chromium Chaos 4/4 | `229b67f9` |
