---
rfc_id: XC-2026-003-storage-locks-atomic-io-recovery
title: "SQLite / Sidecar 并发写锁、原子 IO、坏文件保护与 exclusive_barrier 契约"
type: xc
tier: T3
status: verifying
owner: "PaperForge Architecture"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_rfcs:
  - FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm
  - BE-2026-004C-zotero-readonly-sync-and-easyscholar
  - FS-2026-007A-lossless-sidecar-annotations-and-margin-rail
  - FS-2026-007B-living-memory-card-and-research-records
  - FS-2026-007C-ocr-version-history-and-restore
  - FS-2026-008A-vault-migration-barrier-and-rollback
  - FS-2026-008B-storage-explorer-trash-orphans-and-repair
  - XC-2026-007-human-sovereign-notes-and-zotero-boundary
contracts:
  - "PDF-016"
  - "READ-005"
  - "STO-001"
  - "STO-002"
  - "STO-003"
  - "STO-004"
  - "STO-005"
  - "STO-007"
  - "STO-014"
  - "STATE-008"
  - "RT-009"
---

# [XC] SQLite / Sidecar 并发写锁、原子 IO、坏文件保护与 `exclusive_barrier` 契约

> **文档类型**：跨切面共享机制 / 多域控制权仲裁契约（Cross-Cutting & Arbitration Contract）。
> **触发条件**：跨 ≥2 个产品域/表面的共享机制，或两份及以上 RFC 对同一状态/手势/数据存在控制权冲突时，**严禁在各功能 RFC 中重复定义**，必须在此建立唯一权威裁决。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)。

---

## 一、适用边界与冲突背景（Stage 0）

### 1.1 为什么必须独立成 XC 契约
- **覆盖产品域 / 表面**：SQLite 整理真源（`org_ops.rs`）、Zotero 只读同步（`sync_ops.rs`）、批注与批量 Grounding Sidecar（`annotations_ops.rs` / `annotations_batch_ops.rs`）、Living Memory Card 与研究记录日志（`memory_log_ops.rs`）、OCR 展示层版本恢复（`versions_ops.rs`）、`note set-flag`（`ops_misc.rs`）、Vault 无损升级/回滚/Heavy Cutover（`query_ops.rs` / `main.rs` / `supervisor.rs`）、存储浏览器/`TrashBatch`/数据库压缩（`vault_world.rs` / `storage_ops.rs` / `trash_engine.rs`）、以及 MCP 写工具屏障检查（`mcp.rs`）。
- **历史分散定义导致的真实事故**：
  1. **坏文件与瞬时读错清空用户历史**：`annotations_ops.rs`、`annotations_batch_ops.rs`、`query_ops.rs` 对已有 `annotations.jsonl` 执行 `fs::read_to_string().unwrap_or_default()`，遇非法 UTF-8 截断字节或读锁瞬时失败即视为空文件覆写整文件；`memory_log_ops.rs` 在 `memory-card.json` 损坏时返回空映射导致精炼单维度抹掉其他全部维度；`query_ops.rs` 在 `paperforge.json` 语法损坏时用 `unwrap_or_default()` 抹除用户配置（`GAP-ANNO-01`、`GAP-UPG-01`）。
  2. **无锁 RMW、锁外 TOCTOU 与 DB 镜像静默漂移**：`memory-card.json`、`versions_ops.rs`、`ops_misc.rs`（`note set-flag`）写入均缺顾问锁；`annotations_batch_ops.rs` 在锁外做去重导致 TOCTOU 重复插入；批注 SQLite 同步在 2s 超时后静默吞错；原生 `reading-log`/`project-log` 从不写 SQLite 且重建 DB 不回灌 Sidecar（`GAP-ANNO-02`、`GAP-ANNO-04`、`GAP-ANNO-06`、`GAP-ANNO-07`）。
  3. **读路径抢写锁与 `exclusive_barrier` 覆盖不全**：仅 `upgrade.finalize_heavy_cutover` 持有 `exclusive_barrier`，而 `upgrade --apply`、`upgrade --rollback`、`upgrade.finalize_on_parent_exit` 均未持锁且无 RAII Drop guard（panic 即永久锁库）；前端自动建向量定时器漏检升级屏障（`GAP-UPG-03`）。
  4. **数据库压缩绕过影子校验 & `TrashBatch` 双轨分裂**：`vault_world.rs` 未调用 `storage_ops.rs#db_compact_native` 而在无 `.write.lock` 与 WAL checkpoint 下原地 `VACUUM`；`storage_ops.rs#read_trash_records` 不识 `TrashBatch` 导致 UI 回收项刷新消失（`GAP-UPG-05`、`GAP-UPG-06`）。

### 1.2 唯一权威裁决范围与非目标
- **本契约唯一裁决（Authoritative Scope）**：
  1. 跨模块锁层级与获取顺序（`exclusive_barrier` → 单库/单篇顾问锁 → 原子临时文件替换）；
  2. 读写路径隔离（只读绝不抢 10s 排他写锁）；
  3. 原子 IO、损毁文件 Fail-Closed 保护与损坏行隔离（绝不将读取错误静默变为空文件覆写）；
  4. SQLite 安全压缩（`VACUUM INTO` 影子副本 + 行数校验 + 可恢复交换）与 `TrashBatch` 唯一回收站真源；
  5. 路径规范化与防符号链接/重解析点逃逸守卫。
- **明确不裁决（Non-Goals）**：
  - 用户 `.md` 笔记主权与 Zotero 只读边界的业务归属仲裁归 [XC-2026-007](XC-2026-007-human-sovereign-notes-and-zotero-boundary.md)；
  - Daemon 线程调度模型与子进程取消回收归 [XC-2026-004](XC-2026-004-daemon-dispatch-cancel-lifecycle.md)。

---

## 二、外环：跨切面唯一契约与控制权仲裁矩阵（Stage 1 · 冻结）

### 2.1 共享机制 / 优先级 / 仲裁总表

| 冲突场景 / 共享触点 | 参与方 A | 参与方 B | 唯一裁决规则（优先级 / 归属权） | 违规兜底与可观测信号 |
| :--- | :--- | :--- | :--- | :--- |
| **`exclusive_barrier` 排他升级屏障** | `upgrade --apply` / `--rollback` / `finalize_heavy_cutover` / `finalize_on_parent_exit` | 全部写入路径（`mcp.rs` 写工具、`supervisor.rs` 作业、`vault_world.rs` 存储操作、前端 `_startConvergenceTimer` 自动建向量） | **RAII Drop Guard 全程持有 `exclusive_barrier`**（跨进程写入 `.daemon-state.json`）：获取时取消活跃 jobs 与活跃 StorageOp；屏障激活期间所有写操作与自动同步统一让渡返回 `VAULT_UPGRADE_BARRIER_ACTIVE`；只读浏览不受影响 | Drop Guard 保证 panic 自动释放防永久死锁；前端屏障检查失败时严禁误判为 `false` |
| **读路径 vs 写锁** | `org.tree` / `base-snapshot` / `annotations list` / `versions show` | `paperforge.db.write.lock`（10s 排他写锁） | **纯读路径严禁抢占 10s 排他写锁**，只读打开 SQLite（WAL 模式）与快照；写路径统一按固定锁序持锁并设 `busy_timeout=5000` | `org_ops.rs:570-615, 755-775` 只读开库示例；写锁超时返回可重试 `LOCK_TIMEOUT` |
| **Sidecar 并发写锁与 TOCTOU 防护** | UI 交互写 / MCP 批量写 | 同一论文的 `annotations.jsonl` / `memory-card.json` / `render/fulltext.md` / `reading-log.jsonl` | **「锁内读 → 校验/去重 → 改 → 原子写 → 同步 SQLite → bump `state_seq`」全链路必须在单篇/单日志顾问锁内完成**（如 `annotations.jsonl.lock`、`memory-card.json.lock`、版本锁） | 严禁锁外去重、锁内追加；超时 10s 显式返回 `LOCK_TIMEOUT` |
| **坏文件 / 非 UTF-8 / 瞬时读错** | 磁盘已有 `annotations.jsonl` / `memory-card.json` / `paperforge.json` | 解析与回写操作 | **Fail-Closed 绝对禁止清空覆写**：JSONL 按字节流逐行 `from_utf8_lossy` 容错解码，跳过残缺行并置 `has_corrupt=true`（禁用自动压缩保全证据）；JSON 配置/记忆损坏时**立即阻断写入**并返回结构化错误（如 `config.corrupt_json`） | 严禁在文件已存在时使用 `fs::read_to_string().unwrap_or_default()` 吞错继续覆写 |
| **原子落盘与文件压缩** | 所有状态 JSON、JSONL、配置文件、Sidecar | 崩溃 / 断电 / Windows 防病毒扫描 | 统一经 `platform.rs#atomic_write_bytes`（同目录临时文件 + 刷盘 + `rename_with_retry`）；`append_jsonl_atomic` 必须先检查并补齐尾部换行符；`annotations.jsonl` 当行数 `>= 100` 且 `> 2x` 活跃数且 `!has_corrupt` 时在**所有写路径**触发原子压缩 | 写回失败保留原文件与 `.bak` 快照，绝不产生 0 字节半截文件 |
| **Sidecar 真源 vs SQLite 镜像** | Tier-0 单篇 Sidecar 与 JSONL 日志 | `paperforge.db`（`paper_annotations` / `paper_memory_*` / `reading_log` / `project_log`） | **Sidecar 为 Tier-0 权威真源，SQLite 为查询镜像**：写操作不得在 SQLite 锁超时后静默吞错（须上抛或记待对账告警）；`build_memory_db` 重建数据库时必须完整回灌全部 Sidecar | 彻底消除原生日志不入 SQLite 与重建丢批注/记忆漂移 |
| **SQLite 压缩（`db_compact`）** | `vault_world.rs` 存储操作 | `storage_ops.rs#db_compact_native` | **唯一安全压缩实现**：必须持 `.write.lock` → 检 `PRAGMA integrity_check` → WAL checkpoint → `VACUUM INTO` 独立临时副本 → 逐表校验行数 100% 相等 → 可恢复替换；且 UI 隐藏取消按钮（不可中途强杀） | 禁止在活库上直接 `VACUUM;`；阈值统一为 `>= 8 MiB && >= 3%`（或 `--force`） |
| **回收站真源与路径安全边界** | UI `storage.snapshot` / `storage.op.start` | CLI `storage trash list/restore/purge` / `library.prune` | **统一读写 `TrashBatch` 真源**（向下兼容旧 `manifest.json`）；任何搬移/恢复/清空/升级前必须 `symlink_metadata` 拒绝符号链接/重解析点并校验规范化路径落在目标根内；`trash_move` 强保护 `paperforge.db*`、`annotations.db*`、`vault-manifest.json`、`indexes/`、`ocr/<key>/{raw,canonical,json}`、`backups/legacy-conflicts/` | 越界返回 `UNSAFE_PATH` / `PATH_ESCAPE`；部分失败按实际成功路径集合摘除内存节点，严禁 `take(mv)` |

### 2.2 全生命周期不变量（Invariants）
1. **锁序无死锁不变量**：全局锁序严格为 `exclusive_barrier` → 文件级顾问锁（`paperforge.json.lock` / `annotations.jsonl.lock` / `memory-card.json.lock` / `paperforge.db.write.lock`）→ `.state-seq.json.lock`，严禁逆序嵌套获取。
2. **零静默覆写不变量**：对任意已存在文件发生 I/O 错误、权限错误、非 UTF-8 或 JSON 解析错误时，必须 Fail-Closed 阻断或隔离坏行，绝不得当作空文件覆盖。
3. **RAII 屏障释放不变量**：`exclusive_barrier` 与 `activity_runtime` 任务状态终结必须通过 RAII Drop Guard 保证，任何 `return Err` 或线程 panic 都不得永久锁死 Vault 或存储子系统。
4. **读不阻塞写、写不撕裂读不变量**：所有只读查询走 WAL 只读连接且不抢 10s 排他写锁；所有数据库压缩走 `VACUUM INTO` 影子副本校验交换。
5. **非原子路径零容忍不变量**：跨卷 fallback 仅在真实 `EXDEV` 时允许 copy+verify+remove，普通 `rename` 错不得误制造重复副本。
6. **符号链接与目录穿越零容忍不变量**：升级（含自定义 `system_dir`）、恢复、回收站、`note set-flag` 写入前 100% 通过 `is_symlink_or_reparse` 与规范路径包含校验。

### 2.3 受约束的关联 RFC 双向互链清单

| 关联 RFC ID | 角色（生产者 / 消费者 / 仲裁方） | 必须遵守的本契约条款 |
| :--- | :--- | :--- |
| `FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm` | 生产者 / 消费者 | `org.tree` 与 `base-snapshot` 只读不抢排他写锁；`org_snapshot.json` 原子写盘且失败不静默跳过投影与 `state_seq` |
| `BE-2026-004C-zotero-readonly-sync-and-easyscholar` | 生产者 | Zotero SQLite 有界只读/在线备份读取；`paperforge.db` 原子更新并清理孤儿 `org_memberships` |
| `FS-2026-007A-lossless-sidecar-annotations-and-margin-rail` | 生产者 | `annotations.jsonl` 容错解码禁清空、锁内去重、全写路径压缩、SQLite 同步不吞错与 DB 重建回灌 |
| `FS-2026-007B-living-memory-card-and-research-records` | 生产者 | `memory-card.json` 持单篇锁与损坏保护；`append_jsonl_atomic` 补尾换行；`reading-log`/`project-log` 镜像 SQLite 与去重 |
| `FS-2026-007C-ocr-version-history-and-restore` | 生产者 | `restore`/`reset-live` 持版本锁原子覆写 `render/fulltext.md` 并严格校验路径边界与符号链接 |
| `FS-2026-008A-vault-migration-barrier-and-rollback` | 仲裁方 / 生产者 | 升级/回滚/Heavy Finalizer 统一获取 RAII `exclusive_barrier`；损坏 `paperforge.json` Fail-Closed；快照验证后再迁移 |
| `FS-2026-008B-storage-explorer-trash-orphans-and-repair` | 生产者 / 消费者 | 统一 `TrashBatch` 真源、`db_compact_native` 影子校验交换、核心白名单保护、修复路径写锁与错误诚实上抛 |
| `XC-2026-007-human-sovereign-notes-and-zotero-boundary` | 兄弟仲裁方 | 在本契约锁与路径安全底座之上裁决用户 `.md` 笔记主权、Zotero 只读、回滚目录还原与回收站语义 |

---

## 三、中环：全仓落地与横向对齐台账（Stage 2 · 实时同步）

| # | 契约条款 / 共享基础设施 | 关键核验点 | 状态 | 源码锚点与对齐说明 |
| :-: | :--- | :--- | :-: | :--- |
| **X1** | **基础原子写盘与配置锁** | `paperforge.json.lock` + `.bak` + `atomic_write_bytes` + `org.tree` 只读开库不抢写锁 | `✅` | `crates/paperforge-daemon/src/config_ops.rs:1369-1457, 1668-1748`、`org_ops.rs:570-615, 755-775`、`mcp.rs:107-146`、`platform.rs` |
| **X2** | **MCP 写工具屏障检查** | 写类 MCP 工具读取内存与 `.daemon-state.json` `exclusive_barrier` | `✅` | `crates/paperforge-daemon/src/mcp.rs:2822, 2897-2910, 3819, 3935, 4058, 4098, 4296, 4544` |
| **X3** | **Sidecar 损毁容错、单篇锁与压缩收口** | 清除 `unwrap_or_default()` 覆写清空风险；`memory-card.json` 加锁；`agent-apply` 锁内去重；`add` 触发压缩；`append_jsonl_atomic` 检查尾换行 | `✅` | **GAP-ANNO-01/02 已清零**：`annotations_ops.rs` & `annotations_batch_ops.rs`（字节流 `from_utf8_lossy`、`has_corrupt = true`、非 `NotFound` I/O fail-closed；`handle_add` 触发压缩；批处理先取 `annotations.jsonl.lock` 再去重消 TOCTOU）、`query_ops.rs`（`replay_active_annotations` 字节容错）、`memory_log_ops.rs`（`append_jsonl_atomic` 尾换行守卫、`read_card_*_checked` fail-closed、`memory-card.json.lock` RMW）；测：Rust 325/325 |
| **X4** | **Sidecar → SQLite 同步与 DB 重建回灌** | 批注 DB 同步不再吞错；原生日志写入 SQLite 并去重；`build_memory_db` 回灌全部 Sidecar | `✅` | **GAP-ANNO-04 已清零**：`annotations_ops.rs` & `annotations_batch_ops.rs`（`sync_sqlite_annotation` 返回 `Result` 带重试并透出 `sqlite_sync_warning`）、`memory_log_ops.rs`（`READ-005` 去重 + SQLite `reading_log`/`project_log` 镜像）、`index_ops.rs`（`reingest_sidecars_into_db` 在 `build_memory_db` 回灌 4 类 Sidecar）；测：Rust 325/325 |
| **X5** | **版本锁与 `note set-flag` 写锁/边界安全** | `versions_ops.rs` 加版本锁；`ops_misc.rs` 写 DB 加 `.write.lock` + `busy_timeout` + symlink/边界校验 | `✅` | **GAP-ANNO-06/07 已清零**：`versions_ops.rs`（per-paper `versions.lock` + `bump_vault_state_seq`）、`ops_misc.rs`（`note set-flag` 加 `paperforge.db.write.lock` + `busy_timeout` + symlink/Vault 边界校验）；测：Rust 325/325 |
| **X6** | **全链路 `exclusive_barrier` 与损坏配置 Fail-Closed** | `upgrade --apply`/`--rollback`/`finalize_on_parent_exit` 全接 RAII Drop Guard 屏障并取消 StorageOp；损坏 `paperforge.json` 阻断升级；前端自动建向量守卫升级屏障 | `✅` | **GAP-UPG-01/03 已清零**：`query_ops.rs`（`config.corrupt_json` fail-closed、备份写错阻断、自定义 `system_dir` 防穿越）、`supervisor.rs:637-646, 1107-1152`（RAII `ExclusiveBarrierGuard` 取消活跃 `vault_world` storage op + 并行 job cancel）、`main.rs:761-773` 与 `kernel_router.rs:1024-1039`（`finalize_heavy_cutover` / `upgrade --apply` / `--rollback` 持屏障）、`main.ts:3758-3775`（`_startConvergenceTimer` 跳过自动建向量）；注：`upgrade.finalize_on_parent_exit`（`main.rs:1746-1796`）运行于父进程退出后且未挂 `ExclusiveBarrierGuard`，留待实机升级验证跟进；测：`exclusive_barrier_guard_releases_on_drop_and_panic` + `wave2-settings-upgrade-closed-loop.test.ts` |
| **X7** | **`db_compact_native`、`TrashBatch` 统一与保护白名单** | `vault_world` 调用 `db_compact_native`；CLI `read_trash_records` 支持 `TrashBatch`；补全 `trash_move` 白名单与 `restore_entries` 防越界；取消误 `take(mv)` 与线程 panic 释放 `finish_activity` | `✅` | **GAP-UPG-05/06/06b/07/09 已清零**：`vault_world.rs`（`engine: "rust_native"`、`db_compact` 走 `storage_ops::db_compact_native`、核心白名单保护、`!p.exists()` 替换 `take(mv)`）、`storage_ops.rs`（`read_trash_records` 兼容 `TrashBatch`）、`trash_engine.rs`（仅 `EXDEV` 允许 copy+remove 校验尺寸、`load_checkpoint` 还原 `batch_dir`、`restore_entries` 边界与 `symlink_metadata` 校验）、`storage-explorer.ts:280, 327, 371, 594-691, 811, 1071-1145, 2191`（`opBusy` `finally` 重置、`db_compact` 隐藏取消按钮、`.pf-is-hidden`、阈值 `>= 8 MiB && >= 3%`）、`styles.css:16749-16755, 25922-25925`；测：Rust 325/325 + `wave2-settings-upgrade-closed-loop.test.ts` |

---

## 四、内环：自动化门禁与回归验收（Stage 3 · 实测回填）

| 门禁 / 回归测试 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 闭环卫生与双向互链校验 | `python3 -I scripts/check_closed_loop_hygiene.py` | `[ ]` | 待本批 31/31 RFC 状态同步后统一复跑校验双向互链对称性 |
| Rust 并发锁、损毁容错、屏障与回收站回归 | `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `✅` | Wave 2 已验证：`325/325` Rust 测试通过（含 `exclusive_barrier_guard_releases_on_drop_and_panic`、`supervisor::tests` 49/49）；插件侧 `1,467/1,467` Vitest PASS |
| 真实前后端 E2E 与崩溃恢复演练 | `python3 scripts/ci_real_e2e.py` | `[ ]` | 待真机 Windows/Obsidian 实库环境完成升级/回滚/孤儿回收/断电恢复实测演练 |

---

## 五、迭代与仲裁演进日志（Stage 4 · Living Revision Log）

| 日期 | Revision | 类型 | 变更或裁决原因 | 受影响 RFC 范围 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 初建契约 | 从批注/记忆/版本/升级/存储审计报告抽离全仓 SQLite 与 Sidecar 并发锁、原子 IO、损毁保护及 `exclusive_barrier` 唯一权威契约 | `FS-2026-004B`, `BE-2026-004C`, `FS-2026-007A`, `FS-2026-007B`, `FS-2026-007C`, `FS-2026-008A`, `FS-2026-008B`, `XC-2026-007` | `pending-closure` |
| 2026-12-29 | `v1.1-wave2` | Wave 2 收口转 `verifying` | 闭环 `X3`～`X7`（`GAP-ANNO-01/02/04/06/07`、`GAP-UPG-01/03/05/06/06b/07/09`），诚实标注 `finalize_on_parent_exit` 屏障与真机 E2E 待验；回填 `325/325` Rust、`1,467/1,467` Vitest、`4/4` Chromium UI chaos、`87 CLI / 50 RPC / 2 job` IPC 门禁 | `FS-2026-007A`, `FS-2026-007B`, `FS-2026-007C`, `FS-2026-008A`, `FS-2026-008B`, `XC-2026-007` | `pending-closure` |
