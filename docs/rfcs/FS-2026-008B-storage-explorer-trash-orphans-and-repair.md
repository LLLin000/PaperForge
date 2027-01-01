---
rfc_id: FS-2026-008B-storage-explorer-trash-orphans-and-repair
title: "存储浏览器 × 原子回收站 × 孤儿清理与诊断修复"
type: fullstack
tier: T3
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-30
target_version: "2.1.14"
pr_or_commit: "36ab6249"
related_rfcs:
  - XC-2026-003-storage-locks-atomic-io-recovery
  - XC-2026-004-daemon-dispatch-cancel-lifecycle
  - XC-2026-005-error-erp-honest-degradation
  - XC-2026-007-human-sovereign-notes-and-zotero-boundary
  - BE-2026-009A-daemon-ipc-transport-and-route-coverage
  - FS-2026-008A-vault-migration-barrier-and-rollback
  - FS-2026-008C-state-driven-vault-health-and-healing
contracts:
  - "MEM-018"
  - "STO-001"
  - "STO-002"
  - "STO-003"
  - "STO-004"
  - "STO-005"
  - "STO-007"
  - "STO-014"
  - "UI-009"
  - "UI-010"
---

# [FS] 存储浏览器 × 原子回收站 × 孤儿清理与诊断修复 活 RFC 与闭环设计文档

```yaml rfc-status
module: "升级与存储管理"
ceo_summary: "存储浏览器、原子回收站与保护红线（含 embed.db）已闭环；待 500+ 篇真实库回收还原全链路实机验。"
stage: ci_green
owned_paths:
  - "crates/paperforge-daemon/src/trash_engine.rs"
  - "crates/paperforge-daemon/src/health_ops.rs"
  - "crates/paperforge-daemon/src/probe_ops.rs"
release_gates:
  cuj_e2e: ["CUJ-10"]
  perf_budget: "1,000 篇归档→缓存新鲜→还原 < 15s（SHA-256 零失配）"
  upgrade_compat: "跨盘/symlink 拦截，TrashBatch 支持整批还原"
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

> **文档角色**：PaperForge 孤儿文献检测与可恢复剪枝（`probe lineage` / `library.prune`）、Apple Storage 风格存储浏览器、`TrashBatch` 原子回收站、SQLite 安全影子压缩、`doctor`/`repair`/`reconcile` 诊断修复与 Settings Tab 6 维护面板的唯一权威原子 RFC。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)；源审计快照见 2026-12-29 Wave 1 审计归档快照（基线 `8dc0a378`）。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - 孤儿检测规范路径（`probe_ops.rs:2886-2925`）与原生 `action run library.prune` 入 `TrashBatch`；`VaultWorld` 实时快照 + `TrashIndex` 统一读取 `TrashBatch` 与旧平铺清单；`db_compact` 路由至 `db_compact_native`（写锁 + `VACUUM INTO` + 完整性与行数 100% 校验 + 失败回滚）；`repair --fix` 诚实成功码与 `doctor` `PRAGMA quick_check`；
  - 前端 Tab 6 DB 优化行恢复可见与 `>=8 MiB && >=3%` 阈值对齐、`opBusy` 复位、`db_compact` 隐藏取消键、`VirtualList` 卸载全清理、`PaperForgeOrphanModal`/`PaperForgeConfirmModal` 防卡死与脱敏正则加固；自动化门禁：Rust Daemon **336/336** + Reconstruct **18/18**、Vitest **112 文件 / 1,471**、Chromium UI chaos `4/4`、Preflight **12/12 PASS**、IPC **87 CLI / 58 RPC / 2 job** 全绿。
- **✅ Loop 2 源码深审发现与修复闭环（2 P0 + 3 P1 已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P0]** `crates/paperforge-daemon/src/vault_world.rs:1380-1522`：`trash_move` 已新增大小写不敏感 `is_protected_engine_rel`（同步保护 `indexes/embed.db*`、`paperforge.db*`、`legacy-conflicts`）、在 `canonicalize` 前逐段拦截 `is_reparse_or_symlink` 并复核规范路径，对被拒路径递增 `failed_total` 并上报 `UNSAFE_PATH`。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P0]** `paperforge/plugin/src/views/storage-explorer.ts:246, 254, 332, 1808-1848, 2446-2465`：前端已改为 `const barrierActive = Boolean(rep.barrier_active)` 激活升级期只读降级横幅与禁写按钮，并全量将 `.is-hidden` 统一为规范 `.pf-is-hidden`。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P1]** `crates/paperforge-daemon/src/vault_world.rs:1298-1309, 1525-1645`：`backups_quarantine` 已接入 `d_bg.has_exclusive_barrier(&vault_bg)`；`trash_restore` / `trash_purge` 在 `st.scanning` 或选中项为空时先触发实时 `TrashIndex::scan(&eng_p)`，根除 checkpoint-only 态空转。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P1]** `crates/paperforge-daemon/src/ops_misc.rs:1141-1228`：`library.prune` 现已按篇追踪移动成功态避免部分失败状态分裂，并在 SQLite 清理连接开启 `PRAGMA foreign_keys = ON` 级联清除关联子表。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P1]** `crates/paperforge-daemon/src/trash_engine.rs:552-558, 795-813, 1086-1135, 1217-1263`：`save_checkpoint`、`quarantine_into_batch`、`restore_entries`、`purge_batch_entries` 全部切至 `crate::platform::atomic_write_bytes` 并把 `entries.ndjson`/`batch.json` 写错上报 `errs`。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - `[ ] 真机物理验收项`：500+ 篇真实库中执行页面缓存入回收站 → 重新扫描与重开 Settings 确认 `TrashBatch` 仍在 → CLI `paperforge trash list` 与 UI 数量一致 → 整批还原验证文件与 PDF 阅读完好。
  - **有意不做（Non-Goals / 延后边界）**：不删除或修改用户手写 Markdown 笔记正文、人工批注（`annotations.db*`）、Zotero 外部附件库或 `backups/legacy-conflicts/`；Vault 升级迁移与回滚编排归属 `FS-2026-008A`。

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
  - 后端（`crates/paperforge-daemon/src/`）：`crates/paperforge-daemon/src/probe_ops.rs`（`probe lineage`）、`crates/paperforge-daemon/src/ops_misc.rs`（`action run library.prune`、`repair`、`reconcile`）、`crates/paperforge-daemon/src/vault_world.rs`、`crates/paperforge-daemon/src/storage_ops.rs`、`crates/paperforge-daemon/src/trash_engine.rs`、`fs_arena.rs`、`activity_runtime.rs`、`crates/paperforge-daemon/src/health_ops.rs`（`doctor`、`runtime-health`）、`crates/paperforge-daemon/src/main.rs`（action fallback）。
  - 前端（`paperforge/plugin/src/`）：`views/storage-explorer.ts`、`views/modals.ts`（`PaperForgeModal`、`PaperForgeConfirmModal`、`PaperForgeOrphanModal`、`PaperForgeIssueDraftModal`）、`paperforge/plugin/src/settings-v21-layout.ts`（Tab 6 维护面板）、`paperforge/plugin/src/settings.ts`（`destroy()` 清理）、`views/virtual-list.ts`、`client/paperforge-client.ts`（`storageSnapshot`、`repair`）、`paperforge/plugin/styles.css`。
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
| `action run library.prune` | Immediate | `--scope papers --key K... --confirm library.prune --json` → `{ ok, data: { deleted: string[], failed_keys: string[], trash_batch_id?: string, errors[] } }` | `[x]`（`tests/ipc_route_manifest.json:7` + `crates/paperforge-daemon/src/ops_misc.rs` 原生 handler） |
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
  - **横向兄弟影响**：`PaperForgeModal`、`PaperForgeConfirmModal`、`PaperForgeOrphanModal`、`PaperForgeIssueDraftModal`、`views/virtual-list.ts`、`paperforge/plugin/styles.css` 尾部唯一 `.pf-is-hidden`。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · 实时同步）

> 基于 `8dc0a378` 源码逐行审计；对应 `GAP-UPG-04/05/06/07/09/10/11/12/13/14`（升级迁移切片见 [FS-2026-008A](FS-2026-008A-vault-migration-barrier-and-rollback.md)）。

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **孤儿检测（`probe lineage`）与安全剪枝（`library.prune`）** | 读规范索引与 SQLite `papers`；返回完整元数据；实现 `library.prune` 入 `TrashBatch` | `[x]` | ✅ **GAP-UPG-04a / b 已闭环**：`crates/paperforge-daemon/src/probe_ops.rs:2886-2925` `probe_lineage_native` 优先读取 `indexes/formal-library.json`（保留旧路径回退；单测 `probe_lineage_native_v2_path_detects_orphans` PASS）；`crates/paperforge-daemon/src/ops_misc.rs` 新增原生 `library.prune` 将孤儿 OCR 目录移入 `TrashBatch`（`tests/ipc_route_manifest.json:7`）。 |
| **B2** | **存储快照真源、`TrashBatch` 统一、`db_compact` 安全替换与路径白名单** | `storageSnapshot` 命中 `vault_world`；CLI/UI 共读 `TrashBatch`；`db_compact` 影子校验回滚；严守路径保护与部分失败语义 | `[x]` | ✅ **GAP-UPG-05 / 06 / 07 / 09 已闭环**：`crates/paperforge-daemon/src/vault_world.rs` 输出 `engine: "rust_native"` 且 `paperforge/plugin/src/client/paperforge-client.ts` 兼容实时 `vault_world` 快照；`crates/paperforge-daemon/src/storage_ops.rs:562` `read_trash_records` 统一解析 `TrashBatch` 与历史平铺清单；`crates/paperforge-daemon/src/vault_world.rs` `db_compact` 路由至 `crates/paperforge-daemon/src/storage_ops.rs:2998` `db_compact_native`；`crates/paperforge-daemon/src/vault_world.rs:54` `backups_cleanup_blocked_reason` 同时在快照与执行层强制校验；`trash_move` 保护核心 DB/manifest/父目录并用 `!p.exists()` 替换 `take(mv)`；`crates/paperforge-daemon/src/trash_engine.rs:115-132, 565` 限制 copy+remove 仅用于 `EXDEV`、还原 `batch_dir`、`restore_entries` 强化 Vault 边界 + `symlink_metadata` + manifest 写回报错。 |
| **B3** | **`doctor` / `repair` / `reconcile` 诊断与修复契约** | `repair --fix` 修完返回 `ok: true, rc: 0`；`doctor` 检 SQLite 完整性与升级状态且不暴露绝对路径 | `[x]` | ✅ **GAP-UPG-10 已闭环**：`crates/paperforge-daemon/src/ops_misc.rs` `repair --fix` 在全部问题修复后返回 `ok: true` / exit `0` 并诚实记录锁/写/SQL 错误；`crates/paperforge-daemon/src/health_ops.rs:34-62, 807-824` `resolve_obsidian_config_dir` 兼容自定义 configDir 并为 `doctor` 补齐 `PRAGMA quick_check`（`325/325` Rust 单测通过）。 |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **存储状态闭环、`opBusy` 与 `barrier_active` 只读降级** | 不死锁 `opBusy`；不可取消项隐藏取消键；不拿局部 delta 归零整页；消费 `barrier_active` | `[x]` | ✅ **GAP-UPG-11 已闭环**：`paperforge/plugin/src/views/storage-explorer.ts:594, 679, 1808, 2463` 确保 `opBusy` 在 `{ ok: false }`/缺 `job_id` 时于 `finally` 复位、对 `db_compact`/`cancellable === false` 隐藏取消按钮、`storage-updated` 忽略局部 CLI delta 改为刷新、消费 `rep.barrier_active`（`wave2-settings-upgrade-closed-loop.test.ts`）。 |
| **F2** | **弹窗防卡死、脱敏反馈与无障碍键位** | 忙态禁关；0 孤儿给正向提示；`ConfirmModal` 抛错不卡死；脱敏正则不误伤 | `[x]` | ✅ **GAP-UPG-12 / 14 已闭环**：`paperforge/plugin/src/views/modals.ts:279-315, 349, 387-470, 568-645, 781-788, 1042` 忙态禁用「保留全部」、补 `_closed` 守卫、部分失败更新标题数、成功刷新、0 孤儿/缺 client 诚实 Notice、保留 `has_pdf`/`citation_key`/`authors`/`year`、`ConfirmModal` 捕获错误并在 `finally` 关闭、收紧 Base64 正则并校验 `https://github.com/` URL；`paperforge/plugin/src/views/storage-explorer.ts:1891` `.pf-storage-seg` 补键盘 A11y。 |
| **F3** | **防御式布局、`.pf-is-hidden`、文案诚实性与 `VirtualList` 清理** | DB 优化行可见；统一 `.pf-is-hidden`；窄屏堆叠；文案与回收站/阈值一致；销毁全部 `VirtualList` | `[x]` | ✅ **GAP-UPG-04 / 06b / 13 / 14 已闭环**：`paperforge/plugin/styles.css` 移除隐藏 DB 优化行的 `display: none`；`16749-16755` 在 `@container pfstorage (max-width: 560px)` 下为 `.pf-storage-opt-row` 与 `.pf-trash-group-row` 补窄屏折行；`paperforge/plugin/src/views/storage-explorer.ts:2192-2198` 对齐 DB 压缩阈值（`>= 8 MiB && >= 3%`，兼容 `size_bytes`/`file_bytes` 与 `pct_reclaimable`/`reclaimable_pct`）；`paperforge/plugin/src/views/modals.ts:349` 孤儿确认文案改为可恢复 Trash；`paperforge/plugin/src/views/storage-explorer.ts:280, 327, 1071-1145, 1493, 2503` 统一 `.pf-is-hidden` 并在卸载时销毁全部 `VirtualList`（`browserVList` + Trash 展开明细）。 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[x]` | ✅ `check_closed_loop_hygiene.py` PASS（`css=0-important/tail-hidden/0-self-container`，`lint:css` 0 `!important`） |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[x]` | ✅ `87 CLI / 50 RPC / 2 job` 全绿（含 `tests/ipc_route_manifest.json:7` `action run library.prune`） |
| Rust Clippy & 全量测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[x]` | ✅ `325/325` Rust 单测全绿（含 `probe_lineage_native_v2_path_detects_orphans`、`db_compact_native_verifies_row_counts_and_integrity`、`move_to_trash_refuses_permanent_and_allows_cache_roundtrip`） |
| 插件构建、Typecheck、Vitest、Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[x]` | ✅ `1,467/1,467` Vitest 全绿（含 `wave2-settings-upgrade-closed-loop.test.ts`、`modals.test.ts`、`storage-settings-panel.test.ts`、`ux-settings-storage-wave.test.ts`） |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `[x]` | ✅ `4/4` Chromium UI 混沌套件全绿 |

- **真机待确认项**（保持 `[ ]` 未在真机完成）：`[ ]` 500+ 篇真实库中执行页面缓存入回收站 → 重新扫描与重开 Settings 确认 `TrashBatch` 仍在 → CLI `paperforge trash list` 与 UI 数量一致 → 整批还原验证文件与 PDF 阅读完好。

### 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实证锚点与审查结论 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `ActivityRuntime` 单写互斥与 `main.rs:669` 入口屏障已就位；`storage-explorer.ts:1808-1848` 已改 `Boolean(rep.barrier_active)`、`vault_world.rs:1298-1309, 1525-1645` 已接入实时屏障检查与 checkpoint 态 `TrashIndex::scan` 刷新。 |
| **2. 异常 / 坏数据 / 降级回退** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `db_compact_native` 影子校验回滚与 `repair --fix` 诚实返回码已闭环；`ops_misc.rs:1141-1228` `library.prune` 已按篇追踪并启 `PRAGMA foreign_keys = ON`；`trash_engine.rs:552-558, 795-813, 1086-1135, 1217-1263` 全部切至 `atomic_write_bytes`。 |
| **3. Windows 平台专项风险** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `trash_engine.rs:108-145` 仅限 `EXDEV`(err 17/18) 走 copy+verify+remove 且跳过 OS 垃圾文件；`vault_world.rs:1380-1522` 已落大小写不敏感 `is_protected_engine_rel` 封堵 NTFS 大写路径绕过。 |
| **4. 规模 / 内存 / 性能边界** | 🧪 待真机验 | `VirtualList` 分页（目录 `<=200` / 回收站 `<=100`）与 4 线程并行 `purge_targets_parallel` 已闭环；500+ 篇真实库端到端 `TrashBatch` 往返待真机验证。 |
| **5. UX / CJK / IME / 键盘 / 诚实文案** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | 孤儿确认诚实可恢复文案、`.pf-storage-seg` 键盘 A11y 与窄屏容器查询已闭环；`storage-explorer.ts:246, 254, 332, 1808-1848, 2446-2465` 已全量清除 `.is-hidden` 统一为 `.pf-is-hidden`。 |
| **6. 安全 / 边界 / 隐私隔离** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `restore_entries` 校验 Vault 边界与防 symlink；`vault_world.rs:1380-1522` `trash_move` 已保护 `embed.db*`、在 `canonicalize` 前逐段拒 symlink 并对被拒路径上报 `UNSAFE_PATH`。 |

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 初建活 RFC（拆自 2026-12-29 Wave 1 审计归档快照） | 按单一原子职责将存储浏览器、`TrashBatch` 回收站、孤儿清理与诊断修复拆出为独立 `FS-2026-008B` | 完整继承 `8dc0a378` 审计中的对应切片（`GAP-UPG-04/05/06/07/09/10/11/12/13/14`）与全部 `file:line` 锚点 | 待实现切片认领并补齐 Rust / Vitest / Chromium / E2E 回归 | `22bea4ea` |
| 2026-12-29 | `v1.1-wave2` | Wave 2 闭环收口（`in_progress` → `verifying`） | 关闭全部 10 项存储浏览器/回收站/孤儿清理/诊断修复缺口（`GAP-UPG-04/05/06/06b/07/09/10/11/12/13/14`） | 后端补规范路径 `probe lineage`、`library.prune`、`engine: "rust_native"`、`TrashBatch` 互通、`db_compact_native`、路径白名单、`EXDEV` 限制与 `repair --fix` 成功码；前端补 `opBusy` 复位、`.pf-is-hidden`、DB 优化行显形、`>=8 MiB && >=3%` 阈值、`VirtualList` 全卸载与孤儿/确认弹窗加固 | `325/325` Rust 单测、`1,467/1,467` Vitest、`4/4` Chromium UI 混沌、`87 CLI / 50 RPC / 2 job` IPC 门禁；真机 500+ 篇 TrashBatch 项保留 `[ ]` | `36ab6249` |
| 2026-12-30 | `v1.2-loop2` | Loop 2 源码深审与盲区建档 | 逐行安全与并发审计 `vault_world.rs`/`trash_engine.rs`/`ops_misc.rs`/`storage-explorer.ts` | 新增 `## 0` 闭环总览与 6 维审查清单；定位 P0 `trash_move` Windows 大小写/`embed.db`/symlink 绕过（`vault_world.rs:1388-1444`）、P0 `storage-explorer.ts:1808` `barrier_active === true` 恒假与 `.is-hidden` 残留，以及 P1 `backups_quarantine`/checkpoint 态还原、`library.prune` 部分失败/FK 与 `trash_engine.rs` 非原子清单重写 | 已全部于 `v1.3-loop2-closed` 修复并单测覆盖 | `36ab6249` |
| 2026-12-30 | `v1.3-loop2-closed` | Loop 2 盲区修复闭环 | 关闭 2 项 P0 + 3 项 P1 存储浏览器/回收站/剪枝盲区 | `vault_world.rs:1298-1309,1380-1645`、`ops_misc.rs:1141-1228`、`trash_engine.rs:552-558,795-813,1086-1135,1217-1263`、`storage-explorer.ts:246,254,332,1808-1848,2446-2465` 落地修复并补单测 | Rust Daemon **336/336** + Reconstruct **18/18** + Vitest **112 文件 / 1,471** + Preflight **12/12** + IPC **87 CLI / 58 RPC / 2 job** 全绿 | `working-tree` |
