---
rfc_id: FS-2026-008B-storage-explorer-trash-orphans-and-repair
title: "存储浏览器 × 原子回收站 × 孤儿清理与诊断修复"
type: fullstack
tier: T3
status: in_progress
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_rfcs:
  - XC-2026-003-storage-locks-atomic-io-recovery
  - XC-2026-005-error-erp-honest-degradation
  - XC-2026-007-human-sovereign-notes-and-zotero-boundary
  - FS-2026-008A-vault-migration-barrier-and-rollback
contracts:
  - "MEM-018"
  - "STO-001"
  - "STO-002"
  - "STO-003"
  - "STO-004"
  - "STO-005"
  - "STO-007"
  - "STO-014"
---

# [FS] 存储浏览器 × 原子回收站 × 孤儿清理与诊断修复 活 RFC 与闭环设计文档

> **文档角色**：PaperForge 孤儿文献检测与可恢复剪枝（`probe lineage` / `library.prune`）、Apple Storage 风格存储浏览器、`TrashBatch` 原子回收站、SQLite 安全影子压缩、`doctor`/`repair`/`reconcile` 诊断修复与 Settings Tab 6 维护面板的唯一权威原子 RFC。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)；源审计快照见 `PF-20261229-fs-vault-upgrade-storage-maintenance.md`（基线 `8dc0a378`）。

---

## 一、背景、产品目标与单一职责边界（Stage 0）

### 1.1 端到端用户痛点与闭环目标
- **真实卡点**：
  1. **孤儿文献准确检出、可恢复清理**：点击「检查孤儿文献」必须读取规范路径与 SQLite `papers` 并给出完整元数据（含 `has_pdf`）；0 孤儿须明确提示「库很干净」；勾选删除必须经内联二次确认安全移入 `.paperforge/trash/`（绝不直删用户笔记/PDF），部分失败留弹窗原地重试。
  2. **回收站单一真源与数据库压缩安全**：UI 与 CLI 必须共读同一套 `TrashBatch` 真源（不能在 UI 移入回收站后点刷新就消失）；`db_compact` 必须走 `db_compact_native` 影子副本 + `PRAGMA integrity_check` + 行数 100% 校验 + 失败回滚；`trash_move`/`trash_restore`/`backups_quarantine` 必须严守路径白名单与边界校验。
  3. **诚实诊断修复与 Tab 6 完整可见**：`repair --fix` 修复全部问题后绝不能返回 `ok: false, exit_code: 1`；Tab 6「优化检索数据库」行绝不能被 CSS 藏掉，目录浏览空态不得与旧列表重叠，脱敏反馈不得误伤正常错误码。
- **端到端闭环体验目标**：所有破坏性操作严格遵守「默认未勾选 / 显式二次确认 / 先入 `TrashBatch` 回收站可还原 / 彻底清空需长按强确认」四重安全红线，与 [FS-2026-008A](FS-2026-008A-vault-migration-barrier-and-rollback.md) 的 `exclusive_barrier` 协同降级。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope（前端 / 后端）**：
  - 后端（`crates/paperforge-daemon/src/`）：`probe_ops.rs`（`probe lineage`）、`ops_misc.rs`（`action run library.prune`、`repair`、`reconcile`）、`vault_world.rs`、`storage_ops.rs`、`trash_engine.rs`、`fs_arena.rs`、`activity_runtime.rs`、`health_ops.rs`（`doctor`、`runtime-health`）、`main.rs`（action fallback）。
  - 前端（`paperforge/plugin/src/`）：`views/storage-explorer.ts`、`views/modals.ts`（`PaperForgeModal`、`PaperForgeConfirmModal`、`PaperForgeOrphanModal`、`PaperForgeIssueDraftModal`）、`settings-v21-layout.ts`（Tab 6 维护面板）、`settings.ts`（`destroy()` 清理）、`views/virtual-list.ts`、`client/paperforge-client.ts`（`storageSnapshot`、`repair`）、`styles.css`。
- **Non-Goals**：
  - Vault 老库升级迁移、`exclusive_barrier` 编排、大库切分与时光机回滚拆归 [FS-2026-008A](FS-2026-008A-vault-migration-barrier-and-rollback.md)。
  - 不删除或修改用户手写 Markdown 笔记正文、人工批注（`annotations.db*`）、Zotero 外部附件库或 `backups/legacy-conflicts/`。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-003](XC-2026-003-storage-locks-atomic-io-recovery.md)：`paperforge.db.write.lock`、`db_compact_native` 影子替换、`TrashBatch` 原子 IO、符号链接/路径越界拒绝与 `barrier_active` 只读降级。
  - [XC-2026-005](XC-2026-005-error-erp-honest-degradation.md)：统一错误码 → ERP 恢复、`repair --fix` 诚实成功码、`doctor` 无假绿与严格脱敏反馈。
  - [XC-2026-007](XC-2026-007-human-sovereign-notes-and-zotero-boundary.md)：四重破坏性安全红线，保护用户 `.md` 主笔记、人工批注与 Zotero 只读边界。

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 开工前冻结）

### 2.1 端到端面包板与时序流

```mermaid
sequenceDiagram
    participant U as 研究者 (UI / Tab 6)
    participant P as modals.ts / storage-explorer.ts
    participant D as Rust Daemon (probe_ops / ops_misc / vault_world / trash_engine)
    participant FS as .paperforge/trash & paperforge.db
    alt 孤儿文献清理闭环
        U->>P: 命令面板「检查孤儿文献」或 Sync 后触发
        P->>D: probe lineage --json
        D->>FS: 读 SQLite papers + indexes/formal-library.json 对账
        D-->>P: residuals.papers[] (key/title/citation_key/has_pdf/authors/year)
        U->>P: 勾选目标 -> 内联二次确认 -> 确认移入回收站
        P->>D: action run library.prune --scope papers --key ... --confirm library.prune
        D->>FS: 打包移入 .paperforge/trash/TrashBatch (永不直删用户笔记/PDF)
        D-->>P: deleted[] + failed_keys[] + trash_batch_id
    else 存储维护与回收站闭环
        U->>P: 打开 Tab 6 存储浏览器 (概览 / 目录浏览 / 回收站)
        P->>D: RPC storage.snapshot (实时 VaultWorld + TrashIndex)
        U->>P: 清理缓存 / 压缩 DB / 清理备份 / 还原 / 长按 900ms 清空回收站
        P->>D: RPC storage.op.start (校验 barrier & 路径白名单 & eligibility)
        D->>FS: TrashBatch 原子搬迁 / db_compact_native 影子替换 / 安全清空
        D-->>P: storage.op.progress -> activity.settled -> 完整 storage.updated 快照
    end
```

- **入口与防呆清单**：
  - 命令面板 `paperforge-check-orphans`、Settings Tab 6「存储与维护」（空间浏览器、页面缓存清理、检索数据库优化、历史备份清理、回收站管理、本地索引重建、一键诊断 `doctor` 与修复 `repair`）、Dashboard 同步后触发。
  - **破坏性操作四重安全不变量**：
    1. 永不无回收站直删用户资产（Markdown 笔记、`annotations.db*`、Zotero 外部 PDF、`backups/legacy-conflicts/`）。
    2. `trash_move` 后端强制保护：`indexes/paperforge.db*`、`indexes/annotations.db*`、`vault-manifest.json`、顶层目录（`indexes`、`ocr`、`ocr/<key>`、`backups`、`trash`）、`backups/legacy-conflicts`、`ocr/<key>/{raw,canonical,json}`。
    3. `trash_move` / `trash_restore` / `trash_purge` 强制 `symlink_metadata` 拒绝符号链接/重解析点并校验规范路径落在根边界内。
    4. `db_compact` 持 `.write.lock`、先检 `PRAGMA integrity_check`、`VACUUM INTO` 独立临时副本、逐表校验行数 100% 相等后交换（失败自动回滚）；`backups_quarantine` 强制校验无 `heal_pending` / `heavy_cutover_pending` / 进行中 `.migration-journal.json` / 缺失 `paperforge.db`；彻底清空回收站走 900ms 长按或 `PaperForgeConfirmModal`（默认焦点在「取消」）。
  - **异常与取消流转**：仅对 `cancellable == true` 显示取消按钮（`db_compact` 隐藏取消按钮）；部分失败按实际成功路径集合精确摘除 Arena 节点，失败项保留原地重试；Daemon 重启重扫未完成前不响应空 `items` 的 restore/purge。

### 2.2 前后端唯一共享状态机（SSOT）

| 域 / 规范状态枚举 | 判定条件 | L3 中文/英文显示 | 允许动作 | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| **Orphan**：`idle` / `scanning` | 触发孤儿检测查询 `probe lineage` | 正在检查孤儿文献… | 等待返回 | `clean` / `selecting` / `detect_error` |
| **Orphan**：`clean` | `residuals.papers.length === 0` | 当前无孤儿文献 | 展示正向 Notice 并结束 | `idle` |
| **Orphan**：`selecting` → `confirming` | 列表默认全部未勾选 → 内联红色确认条展开 | 发现 N 篇孤儿文献 / 确认移入回收站 | 勾选/全选/保留全部、取消（归位焦点）、确认清理 | `pruning` / `selecting` / `closed` |
| **Orphan**：`pruning` | `library.prune` 执行中（禁用全部按钮含「保留全部」，拦截 Esc/遮罩） | 正在清理选中项… | 等待完成 | `done` / `partial_retry` / `prune_error` |
| **Orphan**：`partial_retry` / `prune_error` / `done` | 部分/全部失败保留弹窗更新计数 / 全成功刷新视图并关闭 | 部分清理未完成 / 已移入回收站 | 原地重试剩余项 / 关闭 | `confirming` / `closed` |
| **Storage**：`ready` / `op_busy` / `barrier_active` | 实时快照就绪 / 存储写操作进行中 / `barrier_active == true` | 正常 / 维护中… / 迁移锁定只读 | 取消（仅 `cancellable` 项）/ 禁写只读提示 | `ready` |

### 2.3 跨端 IPC / RPC 路由与错误码契约

| RPC / CLI 路由 | 调度模型（遵守 `XC-2026-004`） | 请求 / 响应 Schema | 注册状态 |
| :--- | :--- | :--- | :-: |
| `probe lineage --json` | Immediate | 无 → `{ module: "lineage", state, severity, reason_code, residuals: { papers: [{ key, title, citation_key?, has_pdf?, authors?, year?, collection_path? }] } }` | `[x]` |
| `action run library.prune` | Immediate | `--scope papers --key K... --confirm library.prune --json` → `{ ok, data: { deleted: string[], failed_keys: string[], trash_batch_id?: string, errors[] } }` | `[ ]`（handler 缺失见 `GAP-UPG-04`） |
| `storage.snapshot` / `storage report` | Immediate | `{ refresh?: boolean }` → `{ engine: "rust_native", native_engine: true, revision, scanning, watcher_active, barrier_active, total_bytes, buckets, components[], page_cache, database, backups_cleanup, papers, trash, active_op }` | `[x]` |
| `storage.browse` | Immediate | `{ path, sort_by, sort_dir, query, safety, offset, limit }` → `{ path, breadcrumbs[], total_entries, total_bytes, entries[] }` | `[x]` |
| `storage.trash.items` | Immediate | `{ group_id, query, offset, limit }` → `{ group_id, total, offset, limit, items[] }` | `[x]` |
| `storage.op.start` / `cancel` / `status` | Deferred / Stream | `{ action: cache_quarantine\|backups_quarantine\|trash_move\|trash_restore\|trash_purge\|db_compact, paths?, trash_ids?, group_id?, category?, all?, force? }` → `{ ok, job_id, op, status }` + `storage.op.progress` / `activity.settled` / 完整 `storage.updated` | `[x]` |
| `storage compact` / `trash list\|restore\|purge` | Immediate | `--apply --force --yes --all --group --trash-id --json` → 统一读写 `TrashBatch` + Legacy 双向兼容真源；`compact` 走 `db_compact_native` | `[x]` |
| `doctor --json` / `doctor --reconcile` / `vault.reconcile` | Immediate | `{ scope?, apply?, force? }` → `doctor`: `{ ok: !has_fail, data: { checks[], summary, verdict, next_action } }`；`reconcile`: `{ ok, data: { healed, epoch, ... } }` | `[x]` |
| `repair --fix --fix-paths --json` | Immediate | `--fix? --fix-paths?` → `{ ok: remaining_issues == 0, data: { scanned, divergent[], fixed, remaining_divergent, path_errors, rebuilt, errors[] } }` | `[x]` |

- **错误码 → ERP 恢复映射**（遵守 `XC-2026-005`）：
  - `STORAGE_OP_BUSY` → Notice（4s） → 「已有存储维护任务正在运行，请等待当前任务完成或取消后再试。」 → 「取消当前任务」（可取消项）。
  - `BACKUP_CLEANUP_BLOCKED` → 行内说明 + 禁用按钮 → 「迁移尚未完全结束，为保留回滚能力暂不允许清理历史备份。」 → 「完成库升级」。
  - `UNSAFE_PATH` / `PATH_ESCAPE` → Notice（6s）+ 行内报错 → 「目标路径存在链接或越界风险，已安全拦截且未改动文件。」 → 「刷新存储列表」。
  - `UNSUPPORTED_COMMAND` / `ACTION_UNAVAILABLE` → 行内 `role="alert"` 报错 → 「当前后台核心暂不支持此清理动作，文件未受影响。」 → 「升级后台核心」/「重试」。
  - `IO_ERROR` / 磁盘空间不足 → 行内报错 + 可折叠技术详情 → 「磁盘空间不足或文件被占用，已完成项已保留，可稍后重试。」 → 「仅重试失败项」。
- **三轴预算与兼容（遵守 `XC-2026-003`）**：
  - **兼容**：`TrashIndex` 统一读取 `TrashBatch`（`batch-<stamp>-<id>/batch.json` + `entries.ndjson`）与历史平铺目录（`YYYYMMDD/<id>/manifest.json`），CLI 与 UI 读同一真源。
  - **存储**：`db_compact` 在空闲空间 `≥ 8 MiB` 且 `≥ 3%`（或手动 `--force`）时回收，`VACUUM INTO` 临时副本最大瞬时占用 `≤ 1×` DB 大小并在完成/失败后立即清理。
  - **内存**：目录浏览（`limit <= 200`）与回收站明细（`limit <= 100`）走 `VirtualList` 分页（工作集 `≤ 40 MB`），卸载时必须销毁全部实例。
  - **耗时**：`storage.snapshot` 命中 checkpoint `< 30ms`；`doctor --json` `< 50ms`。
  - **横向兄弟影响**：`PaperForgeModal`、`PaperForgeConfirmModal`、`PaperForgeOrphanModal`、`PaperForgeIssueDraftModal`、`views/virtual-list.ts`、`styles.css` 尾部唯一 `.pf-is-hidden`。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · 实时同步）

> 基于 `8dc0a378` 源码逐行审计；对应 `GAP-UPG-04/05/06/07/09/10/11/12/13/14`（升级迁移切片见 [FS-2026-008A](FS-2026-008A-vault-migration-barrier-and-rollback.md)）。

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **孤儿检测（`probe lineage`）与安全剪枝（`library.prune`）** | 读规范索引与 SQLite `papers`；返回完整元数据；实现 `library.prune` 入 `TrashBatch` | `[ ]` | **GAP-UPG-04 (P0)**：`probe_ops.rs:2814` 读错路径 `engine_dir.join("formal-library.json")` 而非 `engine_dir.join("indexes").join("formal-library.json")` 且完全忽略 SQLite `papers`，导致规范 v2 库 `active_keys` 恒空、`probe lineage` 永不检出孤儿；`2840` 仅返回 `{ key, title: key }` 缺失 `has_pdf`/`citation_key`/`authors`/`year`；`ops_misc.rs:687` 注册了 `library.prune` 但 `1061-1131` `try_handle_action_cli` 无匹配分支落入 `_ => None` -> `main.rs:1359` 返回 `UNSUPPORTED_COMMAND (exit 2)`，孤儿剪枝 100% 失败。 |
| **B2** | **存储快照真源、`TrashBatch` 统一、`db_compact` 安全替换与路径白名单** | `storageSnapshot` 命中 `vault_world`；CLI/UI 共读 `TrashBatch`；`db_compact` 影子校验回滚；严守路径保护与部分失败语义 | `[ ]` | **GAP-UPG-05 (P0)**：`paperforge-client.ts:3626` 校验 `parsed.engine === "rust_native"`，而 `vault_world.rs:245-311` 仅返回 `native_engine: true, native_engine_v2: true` 缺 `engine` 字段，致 `storageSnapshot()` 每次丢弃 live 快照回退 `storageReport()` 双倍扫盘；且 `storage_ops.rs:562-590` `read_trash_records` 盲区不识 `TrashBatch`，导致所有 UI 移入回收站的项目在刷新/重开及 CLI 中全部消失。<br>**GAP-UPG-06 (P0)**：`vault_world.rs:1521-1566` `db_compact` 未调用 `storage_ops.rs:2896` `db_compact_native`，无 `.write.lock`、无 WAL checkpoint 直接 `fs::copy` 易撕裂备份，并在原库直接 `VACUUM;` (`1548`) 无完整性/行数校验与回滚，违背弹窗承诺。<br>**GAP-UPG-07 (P0)**：`vault_world.rs:1336-1345` `trash_move` 漏保护 `indexes/paperforge.db*`、`vault-manifest.json` 及祖先目录 `indexes`/`ocr`/`ocr/<key>`/`backups`；`trash_engine.rs:927-931` `restore_entries` 无 Vault 边界校验且用 `exists()` 跟随符号链接、忽略 manifest 写回错；`vault_world.rs:281, 1258-1318` `backups_cleanup.eligible` 未校验 `heal_pending`/`heavy_cutover_pending`/`.migration-journal.json`/DB 存在且 `backups_quarantine` 完全跳过资格校验。<br>**GAP-UPG-09 (P1)**：`vault_world.rs:1250, 1311, 1389` 用 `targets.into_iter().take(mv)` 更新 Arena，部分失败即错删内存节点；`trash_engine.rs:116-137` 任意 rename 错即 copy+remove 易留重复副本；`vault_world.rs:941, 1404-1493` + `trash_engine.rs:563` checkpoint 窗口内 `items` 为空/`batch_dir` 为 `None` 致立即还原/清空静默空跑；`vault_world.rs:1158-1590` 线程 panic 永不 `finish_activity` 死锁子系统。 |
| **B3** | **`doctor` / `repair` / `reconcile` 诊断与修复契约** | `repair --fix` 修完返回 `ok: true, rc: 0`；`doctor` 检 SQLite 完整性与升级状态且不暴露绝对路径 | `[ ]` | **已落地**：`ops_misc.rs:117-547` (`reconcile`) 与 `health_ops.rs:301-661` (`runtime-health`) 主体完备。<br>**GAP-UPG-10 (P1)**：`ops_misc.rs:1555-1588` + `paperforge-client.ts:4149-4158` `repair --fix` 在已修复全部问题后仍以修复前计数判定 `has_issues=true` 返回 `ok: false, exit_code: 1, VALIDATION_ERROR`，导致每次成功修复都被客户端抛错，且 `1384, 1516, 1543-1547` 忽略锁/写盘/SQL 错误仍累加 `rebuilt`；`health_ops.rs:772-820`, `health_ops.rs:683-886` `build_doctor` 漏 `PRAGMA quick_check`、漏升级/迁移日志/屏障检查、硬编码中英混排分类名并暴露原始绝对路径。 |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **存储状态闭环、`opBusy` 与 `barrier_active` 只读降级** | 不死锁 `opBusy`；不可取消项隐藏取消键；不拿局部 delta 归零整页；消费 `barrier_active` | `[ ]` | **GAP-UPG-11 (P1)**：`storage-explorer.ts:593-619` `storageOpStart` 返回 `{ ok: false }` 不抛错或守护进程断连时 `opBusy` 永久锁死，且 `603, 692` 对不可取消的 `db_compact` 仍显示取消按钮；`2463-2467` 将 CLI `storage_ops.rs:3356, 3443, 3486` 发出的局部 delta 传给 `applySnapshot()` 导致界面瞬间归零为 `0 B`；全文件未消费 `rep.barrier_active`。<br>**GAP-UPG-14 (P1·重建索引刷新)**：`settings-v21-layout.ts:4812` 重建本地索引后未刷新 Base/Storage/Upgrade 缓存且未判失活状态；Tab 6 `settings-v21-layout.ts:4550-4858` 缺失 `doctor`/`repair`/`checkOrphanState` 入口。 |
| **F2** | **弹窗防卡死、脱敏反馈与无障碍键位** | 忙态禁关；0 孤儿给正向提示；`ConfirmModal` 抛错不卡死；脱敏正则不误伤 | `[ ]` | **已落地**：`modals.ts:64-246` 统一 `PaperForgeModal` 焦点陷阱、背景 `inert` 与返回焦点骨架完备；`modals.ts:840-918` `buildRedactedDraft` 白名单品牌类型防路径泄漏骨架完备。<br>**GAP-UPG-12 (P1)**：`modals.ts:571-577` `PaperForgeOrphanModal` 的「保留全部」按钮在 `_pruning` 时既不禁用也不判忙直接 `this.close()` 绕过 `canClose`，且无 `_closed` 守卫、部分失败不更新标题篇数、成功不刷新视图；`modals.ts:605-644` `checkOrphanState` 0 孤儿或无 client 时完全静默零反馈，且 `632-637` 丢弃 `has_pdf` 致全部孤儿误标「无 PDF」；`modals.ts:701-704` `PaperForgeConfirmModal` `_onConfirm` 同步抛错时跳过 `this.close()` 卡死弹窗。<br>**GAP-UPG-14 (P1·A11y 与脱敏)**：`storage-explorer.ts:1891` `.pf-storage-seg` 可点击 `<div>` 缺 `role="button"` / `tabindex="0"` / 键盘响应；`modals.ts:764` 宽泛 Base64 正则 `/[A-Za-z0-9+/]{20,}={0,2}/g` 会误杀 20+ 字符驼峰标识符/报错词；`1042` 未校验 `https://` 与 URL 长度上限。 |
| **F3** | **防御式布局、`.pf-is-hidden`、文案诚实性与 `VirtualList` 清理** | DB 优化行可见；统一 `.pf-is-hidden`；窄屏堆叠；文案与回收站/阈值一致；销毁全部 `VirtualList` | `[ ]` | **已落地**：`settings.ts:14584` `hide()` 已调用 `_storageExplorerHandle?.destroy()`。<br>**GAP-UPG-06 (P0·CSS 藏行与阈值/文案失真)**：`styles.css:25816-25818` `[data-pf-testid="v21-panel-kernel-storage"] .pf-storage-opt-row:nth-child(2) { display: none; }` 直接把 Tab 6 的「优化检索数据库」整行藏掉；`storage-explorer.ts:2179` 承诺影子副本校验替换而实际 `vault_world.rs:1548` 原地 `VACUUM`；`2147` 阈值 10MiB 与后端 `storage_ops.rs:2785` 8MiB+3% 不一致。<br>**GAP-UPG-04 (P0·误导文案)**：`modals.ts:352-353` 孤儿确认文案宣称「永久移除、不可撤销」，与安全进回收站契约冲突。<br>**GAP-UPG-13 (P1·隐藏类与虚拟列表泄漏)**：`storage-explorer.ts:280, 328, 1071, 1084, 1123, 1148` 对 `.pf-storage-dock-cancel` / `.pf-storage-tab-btn` / `.pf-storage-browser-list` / `.pf-storage-browser-empty` 使用无对应 CSS 规则的 `.is-hidden` 而非全局 `.pf-is-hidden`，导致目录浏览旧列表与加载/空/错态同时重叠渲染；`storage-explorer.ts:1088-1095` `browserVList` 闭包锁定首次目录 `maxBytes` 永不更新；`1493` 回收站展开明细每次重绘新建 `VirtualList` 未销毁旧实例；`2493-2510` `destroy()` 漏销毁 `browserVList` 与明细 `VirtualList`。<br>**GAP-UPG-14 (P1·窄屏栈叠)**：`styles.css:16271` `.pf-storage-opt-row`、`18595` `.pf-trash-group-row` 缺 `<=540px`/`<=680px` 折行栈叠适配。 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[ ]` | 待 `GAP-UPG-04/05/06/07/09/10/11/12/13/14` 存储/孤儿/诊断切片收口后执行 |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[ ]` | 待补 `action run library.prune` 与 `storage.snapshot` `engine` 契约后复验 |
| Rust Clippy & 全量测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | 需补 `probe lineage` 规范路径 + `library.prune` 入回收站、`vault_world` 调 `db_compact_native`、`trash_move` 保护 `paperforge.db`、`trash_restore` 防越界、`TrashBatch` CLI 互通、`repair --fix` 返回 `rc=0` 回归 |
| 插件构建、Typecheck、Vitest、Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[ ]` | 需补 `storageSnapshot` 命中 `vault_world`、`storage.updated` 忽略局部 delta、`opBusy` 错误释放、`.pf-is-hidden` 切态、`OrphanModal` 忙态禁关与 0 孤儿提示单测 |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `[ ]` | 待核验 Settings Tab 6（`1440 / 680 / 540px` × Dark/Light）DB 优化行可见、空态无重影、窄屏零溢出及 `PaperForgeOrphanModal` |

- **真机待确认项**：500+ 篇真实库中执行页面缓存入回收站 → 重新扫描与重开 Settings 确认 `TrashBatch` 仍在 → CLI `paperforge trash list` 与 UI 数量一致 → 整批还原验证文件与 PDF 阅读完好。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 初建活 RFC（拆自 `PF-20261229-fs-vault-upgrade-storage-maintenance`） | 按单一原子职责将存储浏览器、`TrashBatch` 回收站、孤儿清理与诊断修复拆出为独立 `FS-2026-008B` | 完整继承 `8dc0a378` 审计中的对应切片（`GAP-UPG-04/05/06/07/09/10/11/12/13/14`）与全部 `file:line` 锚点 | 待实现切片认领并补齐 Rust / Vitest / Chromium / E2E 回归 | `pending-closure` |
