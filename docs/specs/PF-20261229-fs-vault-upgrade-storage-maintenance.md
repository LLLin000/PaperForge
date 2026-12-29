---
spec_id: PF-20261229-fs-vault-upgrade-storage-maintenance
title: "Vault 无损升级迁移 × 孤儿文献清理 × 存储浏览器与诊断维护闭环"
type: fullstack
tier: T3
status: in_progress
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_specs:
  - PF-20261229-fs-base-organizer-zotero-sync
  - PF-20261229-fs-ocr-embed-status-convergence
  - PF-20261229-fs-fetch-webvpn-closed-loop
contracts:
  - "RT-002"
  - "RT-009"
  - "RT-012"
  - "RT-013"
  - "RT-014"
  - "RT-016"
  - "LIB-009"
  - "LIB-010"
  - "MEM-018"
  - "STO-001"
  - "STO-002"
  - "STO-003"
  - "STO-004"
  - "STO-005"
  - "STO-007"
  - "STO-014"
---

# [FS] Vault 无损升级迁移 × 孤儿文献清理 × 存储浏览器与诊断维护闭环 需求与闭环设计文档

> **文档角色**：PaperForge 全仓数据生命周期与安全维护子系统（老库归属识别与双速无损升级、排他屏障与时光机回滚、孤儿文献检测与可恢复清理、Apple Storage 风格存储浏览器 / `TrashBatch` 回收站 / SQLite 安全压缩、以及 `doctor` / `repair` / `reconcile` 诊断与 Settings Tab 6 维护中心）的权威活体需求文档。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)，架构决策见 [docs/ARCHITECTURE.md](../ARCHITECTURE.md)（ADR-008 / ADR-009 / ADR-018 / ADR-024）。
> 本版基于 `8dc0a378` 生产源码逐行对账编写：外环已冻结为完整闭环设计（零待定占位），中环如实记录 14 项真实源码审计开环缺陷（`GAP-UPG-01` ～ `GAP-UPG-14`，含 7 项 P0 数据安全与主链路阻断）。

---

## 一、背景、产品目标与边界（Stage 0）

### 1.1 端到端用户故事与痛点
- **研究者原话 / 真实卡点**：
  1. 从 v1.x 老版升级到 v2.1 `.paperforge/` 隐藏布局时，绝对不能误接管用户的非 PaperForge 普通笔记库；如果 `paperforge.json` 损坏或文件被锁，必须明确阻断并保留原文件；若大库（数万页面缓存）需要重开 Obsidian 完成原子切目录，失败时也必须安全恢复且不能把 Obsidian 关死不重启；若点击「一键回滚」，必须把配置文件与已搬迁目录完整还原，不能留下配置指向旧目录而数据库滞留新目录的脑裂现场。
  2. Zotero 中已删除或移出的旧文献在本地留下孤儿产物时，研究者点击「检查孤儿文献」希望看到准确标题、PDF 状态和明确反馈（无孤儿也要告知「库很干净」），勾选删除时必须经过二次确认并安全移入 `.paperforge/trash/` 可恢复，且部分失败时留在弹窗中原地重试。
  3. 在设置页「存储与维护（Tab 6）」中查看空间占用、清理页面缓存、压缩检索数据库、管理回收站时，UI 与 CLI 必须读同一套回收站真源（不能在 UI 移入回收站后点刷新就凭空消失），压缩数据库必须走 shadow-copy + 行数校验 + 失败回滚，且任何操作都不能误删正在使用的 `paperforge.db`、批注库或 Tier-0 OCR 原件。
  4. 运行 `doctor` / `repair` / 诊断反馈时，必须给出真实、可执行的诊断与修复结果（修复成功绝不能报 `exit_code=1` 抛错），并严格脱敏本地路径与凭据。
- **端到端闭环体验目标**：
  - **零误触、零静默丢数据、零不可逆误删、零卡死弹窗**：升级、回滚、孤儿清理、存储回收与诊断修复全部共享后端排他屏障与 `TrashBatch` 原子回收站真源，所有破坏性操作遵守「默认未勾选 / 显式二次确认 / 先入回收站可还原 / 彻底清空需长按或强确认」四重安全红线。

### 1.2 范围、非目标与架构影响
- **In Scope**：
  - **后端（`crates/paperforge-daemon/src/`）**：
    - 升级归属检测、Census、Apply/Cutover、Heal、Refresh、Rollback 与 Heavy Finalizer：`query_ops.rs`、`main.rs`、`supervisor.rs`、`kernel_router.rs`。
    - 孤儿检测与清理：`probe_ops.rs`（`probe lineage`）、`ops_misc.rs`（`action run library.prune`、`repair`、`reconcile`）。
    - 存储分析、文件树浏览、安全压缩与原子回收站：`vault_world.rs`、`storage_ops.rs`、`trash_engine.rs`、`fs_arena.rs`、`activity_runtime.rs`。
    - 健康诊断与版本恢复：`health_ops.rs`（`doctor`、`runtime-health`）、`versions_ops.rs`。
  - **前端（`paperforge/plugin/src/`）**：
    - 升级弹窗与升级后维护区：`views/upgrade-modal.ts`、`views/asset-upgrade-card.ts`。
    - 孤儿清理、破坏性确认、脱敏反馈与版本恢复弹窗：`views/modals.ts`、`views/version-restore-modal.ts`。
    - 存储浏览器与 Tab 6 维护面板：`views/storage-explorer.ts`、`settings-v21-layout.ts`、`settings.ts`。
    - 升级屏障与后台维护调度：`main.ts`、`client/paperforge-client.ts`、`styles.css`。
  - **伴随仓**：无直接代码改动（仅由 `health_ops.rs` 探测 `paperforge-ocr-rs` / `paperforge-embed` 就绪度）。
- **Non-Goals**：
  - 不在 Obsidian 侧删除或修改用户的 Zotero 原始数据库及 Zotero 外部附件库。
  - 不在任何自动清理/修复路径中修改或删除用户手写 Markdown 笔记正文、人工批注（`annotations.db`）或 `backups/legacy-conflicts/` 冲突留存目录。
  - 不恢复已退役的 Python 运行时路径（严格遵守 ADR-024 全 Rust 原生核）。
- **是否需要同步新增 ADR**：`[x] 否（已由 ADR-008 / ADR-009 / ADR-018 / ADR-024 覆盖）`

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 冻结）

### 2.1 端到端面包板与时序流（End-to-End Breadboarding）

#### A. Vault 升级 / 重目录切分 / 回滚端到端时序
```mermaid
sequenceDiagram
    participant U as "研究者 (UI)"
    participant P as "Plugin (main.ts / upgrade-modal.ts)"
    participant D as "Rust Daemon (main / supervisor / query_ops)"
    participant FS as "Vault FS (.paperforge / paperforge.json)"

    U->>P: "启动加载 / 点击升级横幅 / 命令面板触发"
    P->>D: "CLI upgrade --plan --json [--fast-summary]"
    D->>FS: "Tier1 强证据 + Tier2 有界探测 + 损坏/锁阻断检查"
    D-->>P: "provenance + census + category_a/b/c + is_heavy_cutover"
    alt "fresh_or_foreign 或 standard_current"
        P-->>U: "零打扰，不弹窗不展示横幅"
    else "veteran_legacy / veteran_rescue"
        P-->>U: "展示非阻塞升级横幅 -> 点击打开 UpgradeModal"
        U->>P: "确认 Zotero 同步范围 -> 点击「立即无损升级」"
        P->>D: "upgrade --apply --fast-cutover [--defer-heavy-dirs]"
        D->>D: "acquire_exclusive_barrier (取消活跃 Job + 活跃 StorageOp)"
        D->>FS: "fail-closed 完整回滚快照 -> 迁移配置 v2 -> 搬迁子目录 -> 写 vault-manifest"
        D->>D: "release_exclusive_barrier (RAII Drop Guard)"
        alt "普通库 (非 heavy)"
            D-->>P: "applied=true, heavy_cutover_pending=false"
            P->>D: "job.submit(upgrade.heal) 真实 apply=true 对账与派生修复"
            P-->>U: "绘制完成对勾 + 刷新五表面 + 解除自动同步屏障"
        else "大库 (heavy_cutover_pending=true)"
            D-->>P: "applied=true, heavy_cutover_pending=true"
            P->>P: "保存 system_dir + 清空当前 Vault IndexedDB 缓存"
            P->>D: "RPC upgrade.finalize_on_parent_exit (parent_pid, relaunch)"
            D-->>P: "armed=true (独立 finalizer 进程就绪)"
            P->>P: "关闭当前 Obsidian 窗口"
            D->>FS: "等待父进程退出 -> O(1) 原子 rename ocr/trash -> 清 pending -> 无论成败必定重启 Obsidian"
        end
    end
```

#### B. 孤儿文献检测清理 & 存储维护端到端时序
```mermaid
sequenceDiagram
    participant U as "研究者 (UI / Tab 6)"
    participant P as "modals.ts / storage-explorer.ts"
    participant D as "Rust Daemon (probe_ops / ops_misc / vault_world / trash_engine)"
    participant FS as ".paperforge/trash & paperforge.db"

    alt "孤儿文献清理闭环"
        U->>P: "命令面板「检查孤儿文献」或 Sync 后触发"
        P->>D: "probe lineage --json"
        D->>FS: "读取 SQLite papers + indexes/formal-library.json 对账 ocr/* 与孤立工作区"
        D-->>P: "residuals.papers[] (含 key/title/citation_key/has_pdf/authors/year)"
        alt "0 篇孤儿"
            P-->>U: "明确 Notice「当前文献库无孤儿工作区」"
        else "发现 >=1 篇孤儿"
            P-->>U: "打开 OrphanModal (默认全不选)"
            U->>P: "勾选目标 -> 点「移入回收站」-> 内联二次确认"
            P->>D: "action run library.prune --scope papers --key ... --confirm library.prune"
            D->>FS: "将选中派生产物打包移入 .paperforge/trash/TrashBatch (永不直删用户笔记/PDF)"
            D-->>P: "deleted[] + failed_keys[] + trash_batch_id"
            P-->>U: "全成功则关闭并刷新五表面；部分失败留弹窗高亮失败项原地重试"
        end
    else "存储维护与回收站闭环"
        U->>P: "打开 Tab 6 存储浏览器 (概览 / 目录浏览 / 回收站)"
        P->>D: "RPC storage.snapshot (实时 VaultWorld + TrashIndex)"
        U->>P: "清理缓存 / 压缩 DB / 清理备份 / 还原 / 长按清空回收站"
        P->>D: "RPC storage.op.start (校验 barrier & 路径白名单 & eligibility)"
        D->>FS: "TrashBatch 原子搬迁 / db_compact_native 影子替换 / 4 线程安全清空"
        D-->>P: "storage.op.progress -> activity.settled -> 完整 storage.updated 快照"
        P-->>U: "解除 opBusy、精准提示成功/部分失败/取消、原地补丁刷新"
    end
```

- **入口与防呆清单**：
  - **升级触发入口**：启动后台 `refreshUpgradePlan({ fast: true })`、Companion/Settings 顶部非阻塞横幅、Library 卡片升级门禁、Tab 6 维护区、命令面板 `paperforge-vault-upgrade`。当 `_upgradeModalOpen === true` 或处于 `fresh_or_foreign` / `standard_current` 时禁止重复弹出。
  - **孤儿检测入口**：命令面板 `paperforge-check-orphans`、Settings Tab 6 维护操作区、Dashboard 同步后触发。无孤儿时必须给出正向提示而非静默无响应。
  - **存储与诊断入口**：Settings Tab 6「存储与维护」（空间浏览器、页面缓存清理、检索数据库优化、历史备份清理、回收站管理、本地索引重建、一键诊断 `doctor` 与修复 `repair`）。
  - **前置缺失直达修复**：发现 `config.corrupt_json` 或 `db.file_locked` 时，升级弹窗展示阻断卡片 + 「重新检测」按钮（防连点 + `try/catch`）；发现 `VAULT_UPGRADE_BARRIER_ACTIVE` 时，Storage Explorer 显示只读屏障提示条并禁用全部写操作按钮。
  - **终态收敛保证**：升级 `apply` 必须收敛到 `standard_current`（含 `heal_pending=false`、`heavy_cutover_pending=false`、`layout_version=2`）；孤儿清理必须收敛到 `residuals == 0` 且产物落入可还原的 `TrashBatch`；数据库压缩必须收敛到 `PRAGMA integrity_check == ok` 且核心表行数 100% 相等，失败自动回滚。

---

### 2.2 前后端唯一共享状态机（Single Source of Truth Statechart）

#### A. Vault 升级与排他屏障状态机
| 规范状态枚举（Backend SSOT） | 含义与判定条件 | UI 中文显示（L3 ≤14 字） | 允许动作 | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| `fresh_or_foreign` | Tier1 与 Tier2 均无 PaperForge 证据（绝不误触普通库） | （静默隐藏） | 正常初始化向导 | `standard_current` |
| `standard_current` | `layout_version >= 2` 且 `system_dir == .paperforge` 且无残留老目录/无 `heavy_cutover_pending`/无 `config.migrate_v2` | `库结构已是最新` | 后台维护、可选清理/回滚（若存在备份） | `standard_current` / `rollback_running` |
| `veteran_legacy` / `veteran_rescue` | 检测到老引擎目录 / v1 `paperforge.json` / 缺失 `vault-manifest.json` / `heavy_cutover_pending=true` / Tier2 笔记特征 | `可无损升级库结构` | 查看详情、暂缓本会话、打开升级弹窗（阻断自动同步与自动建向量） | `upgrade_blocked` / `upgrade_applying` |
| `upgrade_blocked` | `category_c_tamper` 含 `config.corrupt_json` 或 `db.file_locked` | `需先解决阻塞项` | 重新检测、打开文件排查（主按钮禁用并抖动提示） | `veteran_legacy` / `upgrade_applying` |
| `upgrade_applying` | 已获取 `exclusive_barrier`，正在备份→迁配置→搬目录→写 manifest | `正在无损迁移…` | 禁止关闭弹窗（Esc/遮罩拦截提示）、等待完成 | `heavy_cutover_arming` / `upgrade_healing` / `upgrade_failed` |
| `heavy_cutover_arming` | `heavy_cutover_pending=true`，正在保存配置→清 IndexedDB→拉起退出后搬迁助手 | `准备重启完成迁移…` | 失败则保留窗口重试；成功后自动关闭并重启 Obsidian | `standard_current` / `upgrade_failed` |
| `upgrade_healing` | `apply` 已提交，`upgrade.heal` 正在后台执行真实 `reconcile(apply=true)` 与派生修复 | `后台修复索引中…` | 查看进度条（阅读/批注保持解锁） | `standard_current` / `upgrade_failed` |
| `rollback_running` | 已获取 `exclusive_barrier`，正在从最新 `upgrade-*` 快照还原配置、manifest 与已搬迁目录 | `正在回滚到升级前…` | 等待完成（禁止并发读写） | `veteran_legacy` / `rollback_failed` |
| `upgrade_failed` / `rollback_failed` | 任意步骤失败且已记录结构化错误 | `迁移未完成，可重试` | 保留原数据与上下文、查看原因、重试剩余步骤或回滚 | `upgrade_applying` / `rollback_running` |

#### B. 孤儿文献清理状态机（`PaperForgeOrphanModal` × `probe lineage` × `library.prune`）
| 规范状态枚举 | 含义与判定条件 | UI 中文显示（L3 ≤14 字） | 允许动作 | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| `idle` / `scanning` | 触发孤儿检测，正在查询 `probe lineage` | `正在检查孤儿文献…` | 等待返回 | `clean` / `selecting` / `detect_error` |
| `clean` | `residuals.papers.length === 0` | `当前无孤儿文献` | 展示正向 Notice 并结束 | `idle` |
| `selecting` | 弹窗展示孤儿列表（**默认全部未勾选**） | `发现 N 篇孤儿文献` | 勾选/全选/保留全部（关闭）、点「移入回收站 (K)」 | `confirming` / `closed` |
| `confirming` | 内联红色确认条展开，清晰说明范围与可从回收站恢复 | `确认移入回收站` | 取消（焦点归位删除键）、确认清理 | `pruning` / `selecting` |
| `pruning` | 正在执行 `action run library.prune`（禁用全部按钮含「保留全部」，拦截 Esc/遮罩关闭） | `正在清理选中项…` | 等待完成（不可误关弹窗） | `done` / `partial_retry` / `prune_error` |
| `partial_retry` / `prune_error` | 部分/全部项失败，已成功项从列表移除并更新标题计数，保留弹窗 | `部分清理未完成` | 查看行内错误、原地重试剩余项、关闭 | `confirming` / `closed` |
| `done` | 选中项全部成功移入 `.paperforge/trash/` | `已移入回收站` | 刷新 Base/Companion/Storage 并关闭弹窗 | `closed` |

#### C. 破坏性操作四重安全不变量（Destructive-Action Safety Invariants）
1. **永不无回收站直删用户资产**：任何清理/升级/压缩/孤儿移除操作**严禁**直接永久删除用户 Markdown 笔记、人工批注（`annotations.db*`）、Zotero 外部 PDF、或 `backups/legacy-conflicts/`；可回收派生文件必须先经 `TrashBatch` 原子移入 `.paperforge/trash/`。
2. **核心运行态资产强白名单保护**：`storage.op.start("trash_move")` 必须在后端强制拒绝以下路径及任意祖先/子路径逃逸：`indexes/paperforge.db*`、`indexes/annotations.db*`、`vault-manifest.json`、顶层保护目录（`indexes`、`ocr`、`ocr/<key>`、`backups`、`trash`）、`backups/legacy-conflicts`、以及 `ocr/<key>/{raw,canonical,json}`。
3. **跨边界路径防逃逸**：`upgrade --apply`（含自定义 `system_dir`）、`finalize_heavy_cutover`、`trash_move`、`trash_restore`、`trash_purge` 在读写删除前**必须**执行 `symlink_metadata` 拒绝符号链接/重解析点，并校验规范化路径严格落在目标根边界（`vault_root` 或 `.paperforge/trash`）以内。
4. **失败闭环（Fail-Closed）与二次确认**：
   - `upgrade --apply` 必须在创建并验证完整回滚快照（配置 + manifest + 目录清单）后才允许执行任何修改；快照创建失败立即中止。
   - `db_compact` 必须持有 `.write.lock`、先检源库 `PRAGMA integrity_check`、`VACUUM INTO` 独立临时副本、逐表校验行数 100% 相等后才以可恢复方式交换，失败自动验证回滚。
   - `backups_quarantine` 必须在后端强制校验升级已完成（无 `heal_pending` / `heavy_cutover_pending` / 进行中 `.migration-journal.json` / 缺失 `paperforge.db`）方可放行。
   - 彻底清空回收站必须走长按确认（Hold-to-Confirm 900ms）或 `PaperForgeConfirmModal` 强确认（默认焦点在「取消」）。

- **异常与取消流转**：
  - 用户取消（`storage.op.cancel` / `PAPERFORGE_STOP`）：仅对 `cancellable == true` 操作展示取消按钮（`db_compact` 不可中途强杀，隐藏取消按钮）；取消后已搬迁项完整落盘至当前 `TrashBatch` 并刷新 Arena + TrashIndex + 发出 `cancelled` 终态。
  - 部分失败（批量清理/还原/孤儿剪枝）：成功项立即生效并从内存树精确摘除（按实际成功的路径集合而非 `take(mv)`），失败项保留原位并汇总于 `errors[]` 与前端提示，支持原地重试。
  - 进程/宿主重启恢复：Daemon 重启后自动重扫 `.paperforge` 建立完整 `FsArena` + `TrashIndex`（未完成全扫前不响应空 `items` 的 restore/purge）；`finalize_on_parent_exit` 无论切分成功或失败，均必须重新拉起 Obsidian 并通过日志与 manifest 状态向用户汇报，绝不静默关死宿主。

---

### 2.3 跨端 IPC / RPC 协议与错误码契约（冻结区）

> 所有路由须与 `tests/ipc_route_manifest.json` 保持同步并通过 `node scripts/check_ipc_route_coverage.mjs`。

| RPC / CLI 路由 | 请求参数 Schema（必填/选填） | 响应与流式进度 Schema | 注册状态 |
| :--- | :--- | :--- | :-: |
| `upgrade --plan --json` | `--fast-summary?` | `{ ok, data: { fast_summary, provenance, manifest_state, rollback_available, census, summary, category_a_auto, category_b_reconfig, category_c_tamper, cleanup_candidates, ocr_engine_upgrades } }` | `✅` |
| `upgrade --apply --json` | `--fast-cutover? --defer-heavy-dirs? --quarantine-only? --quarantine-ids? --no-rebuild-db? --zotero-source-mode? --zotero-selected-collections? --zotero-data-dir?` | `{ ok, data: { applied, errors[], fast_cutover, heavy_cutover_pending, manifest_written, migrated_config, moved_legacy_items[], preserved_conflicts[], backup_dir, executed_steps[] } }` | `✅` |
| `upgrade --heal --json` / `job.submit("upgrade.heal")` | `--backfill-ocr? --page-cache-audit-only? --priority-key? --limit?` | `{ ok, data: { healed, processed_workspaces, backfilled_ocr, reconciled, page_cache_audit_only, errors[] } }` + NDJSON `progress/result` | `✅` |
| `upgrade --refresh-assets --json` | `--limit?` | `{ ok, data: { refreshed, skipped, errors[] } }` | `✅` |
| `upgrade --rollback --json` | 无 | `{ ok, data: { rolled_back, restored_from, restored_files[], restored_dirs[], reason?, errors[] } }` | `✅` |
| `upgrade.finalize_heavy_cutover` (RPC) | `{ legacy_dir?: string }` | `{ ok, moved[], fallback_needed, fallback_used, legacy_conflicts_count, legacy_conflicts_preserved }` | `✅` |
| `upgrade.finalize_on_parent_exit` (RPC) | `{ parent_pid: number, legacy_dir?: string, relaunch_exe?: string, relaunch_uri?: string }` | `{ ok, armed: boolean, parent_pid: number }` | `✅` |
| `probe lineage --json` | 无 | `{ module: "lineage", state, severity, reason_code, residuals: { papers: [{ key, title, citation_key?, has_pdf?, authors?, year?, collection_path? }] } }` | `✅` |
| `action run library.prune` | `--scope papers --key K... --confirm library.prune --json` | `{ ok, data: { deleted: string[], failed_keys: string[], trash_batch_id?: string, errors[] } }` | `[ ]`（路由在 `action` 下，handler 缺失见 `GAP-UPG-04`） |
| `storage.snapshot` / `storage report` | `{ refresh?: boolean }` | `{ engine: "rust_native", native_engine: true, revision, scanning, watcher_active, barrier_active, total_bytes, buckets, components[], page_cache, database, backups_cleanup, papers, trash, active_op }` | `✅` |
| `storage.browse` | `{ path, sort_by, sort_dir, query, safety, offset, limit }` | `{ path, breadcrumbs[], total_entries, total_bytes, entries[] }` | `✅` |
| `storage.trash.items` | `{ group_id, query, offset, limit }` | `{ group_id, total, offset, limit, items[] }` | `✅` |
| `storage.op.start` / `cancel` / `status` | `{ action: cache_quarantine\|backups_quarantine\|trash_move\|trash_restore\|trash_purge\|db_compact, paths?, trash_ids?, group_id?, category?, all?, force? }` | 启动回执 `{ ok, job_id, op, status }`；实时推送 `storage.op.progress`、`activity.settled`、完整 `storage.updated` | `✅` |
| `storage compact` / `trash list\|restore\|purge` | `--apply --force --yes --all --group --trash-id --json` | 统一读写 `TrashBatch` + Legacy 双向兼容真源；`compact` 走 `db_compact_native` | `✅` |
| `doctor --json` / `doctor --reconcile` / `vault.reconcile` | `{ scope?, apply?, force? }` | `doctor`: `{ ok: !has_fail, data: { checks[], summary, verdict, next_action } }`；`reconcile`: `{ ok, data: { healed, epoch, ... } }` | `✅` |
| `repair --fix --fix-paths --json` | `--fix? --fix-paths?` | `{ ok: remaining_issues == 0, data: { scanned, divergent[], fixed, remaining_divergent, path_errors, rebuilt, errors[] } }` | `✅` |

- **错误码 → 前端 ERP 三段式文案映射表**：

| 后端 `ErrorCode` | 真实根因 | 前端呈现方式 | L3 人类可读文案（问题 + 原因） | 可执行恢复按钮（Action CTA） |
| :--- | :--- | :--- | :--- | :--- |
| `VAULT_UPGRADE_BARRIER_ACTIVE` | 正在执行库结构升级或回滚，排他屏障激活 | Banner / Toast（持久） | 「正在进行库结构迁移，当前写入已暂时锁定，原数据安全无损。」 | 「等待完成后重试」 |
| `CONFIG_CORRUPT` / `config.corrupt_json` | `paperforge.json` 语法损坏 | UpgradeModal 阻断卡片 | 「配置文件格式损坏，为避免覆盖旧设置已暂停升级。」 | 「重新检测」/ 提示检查 `paperforge.json` |
| `db.file_locked` | `paperforge.db` 被其他进程占用 | UpgradeModal 阻断卡片 | 「检索数据库正被占用，关闭冲突程序后即可继续迁移。」 | 「重新检测」 |
| `ROLLBACK_UNAVAILABLE` | `.paperforge/backups/upgrade-*` 快照缺失 | Notice（8s） | 「未找到可回滚的升级快照，当前文献库未被修改。」 | 「查看存储浏览器」 |
| `STORAGE_OP_BUSY` | 已有存储写操作在执行 | Notice（4s） | 「已有存储维护任务正在运行，请等待当前任务完成或取消后再试。」 | 「取消当前任务」（可取消项） |
| `BACKUP_CLEANUP_BLOCKED` | 升级未完成、迁移日志未闭环或数据库缺失 | 行内说明 + 禁用按钮 | 「迁移尚未完全结束，为保留回滚能力暂不允许清理历史备份。」 | 「完成库升级」 |
| `UNSAFE_PATH` / `PATH_ESCAPE` | 符号链接、重解析点或越界路径 | Notice（6s）+ 行内报错 | 「目标路径存在链接或越界风险，已安全拦截且未改动文件。」 | 「刷新存储列表」 |
| `UNSUPPORTED_COMMAND` / `ACTION_UNAVAILABLE` | 后端版本不匹配或动作未注册 | 行内 `role="alert"` 报错 | 「当前后台核心暂不支持此清理动作，文件未受影响。」 | 「升级后台核心」/「重试」 |
| `IO_ERROR` / 磁盘空间不足 | 权限不足、文件锁或磁盘已满 | 行内报错 + 可折叠技术详情 | 「磁盘空间不足或文件被占用，已完成项已保留，可稍后重试。」 | 「仅重试失败项」 |

---

### 2.4 跨表面单一真源一致性矩阵（Cross-Surface Sync）

| 表面 | 订阅的事件 / 刷新机制 | 变更后预期 UI 状态 | 防冲突策略 |
| :--- | :--- | :--- | :--- |
| **Base 表格 / 卡片 / 树** | `paperforge:state-changed` + `refreshBaseSnapshot` | 升级完成 / 孤儿剪枝 / `repair` / `reconcile` 后同步刷新文献行与计数，不残留已剪枝孤儿项 | 升级期间通过 `exclusive_barrier` 阻断后台自动同步与自动建向量，避免读写打架 |
| **Companion 伴读侧栏** | `paperforge:state-changed` + `getUpgradePlanCache()` | `needs_upgrade=true` 且未本会话忽略时顶部渲染非阻塞升级横幅；升级完毕即时消失 | 阅读、搜索、批注全程不锁死；`dismissUpgradeBannerForSession` 仅隐藏本会话 |
| **悬浮球 & 队列抽屉** | `daemonJobs`（`upgrade.heal`）+ `activity.progress` / `settled` | 展示后台 `upgrade.heal` 进度与完成通知，终态自动收敛 | `upgrade.heal` 与 `ocr`/`index` 互斥并受 `exclusive_barrier` 管控 |
| **PDF / 翻译 / 重构阅读器** | `paperforge:state-changed` | 升级迁移期间只读浏览不受打断；重目录切分重启后自动按 `.paperforge/ocr` 读取缓存 | 重目录切分前先释放缓存并通过 `finalize_on_parent_exit` 原子重命名 |
| **Settings Tab 6（存储与维护）** | `paperforge:storage-updated`、`paperforge:storage-op-progress`、`paperforge:activity-settled`、`VaultStateStore` | 原地补丁更新总容量、分布条、文献就绪条、缓存/DB/备份卡片、回收站分组与升级维护区；`barrier_active` 时显示屏障提示并禁用写按钮 | 持久保留 `Trash` 头部（含长按确认按钮）与搜索栏 DOM，避免推送打断用户交互；只接受完整快照对象，不拿 CLI 局部 delta 覆盖整页 |

---

### 2.5 数据迁移、升级兼容与三轴预算
- **SQLite / 配置 / 凭据兼容**：
  - 老版本（`System/PaperForge`、`99_System/PaperForge`、自定义 `system_dir`、v1 `paperforge.json`）升级到 v2.1 `.paperforge/` 时，100% 保留用户未知配置键、密钥存储（OS Keyring）、`data.json`、Markdown 笔记正文、批注库及 `backups/legacy-conflicts/` 同名冲突留存。
  - `TrashIndex` 统一读取 `TrashBatch`（`batch-<stamp>-<id>/batch.json` + `entries.ndjson`）与历史平铺目录（`YYYYMMDD/<id>/manifest.json`），CLI 与 UI 读同一真源。
- **存储 / 内存 / 性能三轴预算**：
  - **存储**：回滚快照仅增量备份关键元数据与目录映射（不含重复拷贝 GB 级 `ocr/` 实体文件，通过 O(1) 同卷 `rename` 实现双向可逆）；页面缓存与历史备份均以原子 `TrashBatch` 打包，避免在 NTFS/APFS 生成数万个小 `manifest.json` 碎片目录；`db_compact` 在空闲空间 ≥ 8 MiB 且 ≥ 3%（或手动 `--force`）时回收，`VACUUM INTO` 临时副本最大瞬时占用 ≤ 1× DB 大小并在完成/失败后立即清理。
  - **内存**：`FsArena` 内存树按目录增量重扫，目录浏览器与回收站明细强制使用窗口分页 + `VirtualList`（单页 `limit <= 200`，回收站明细 `limit <= 100`，工作集 ≤ 40 MB）；卸载时必须销毁全部 `VirtualList` 与事件订阅。
  - **耗时**：`upgrade --plan --fast-summary` < 15ms（Zero-Python）；`upgrade --apply --fast-cutover` 同卷 rename < 2s；`storage.snapshot` 命中 checkpoint < 30ms（后台异步全扫对账）；`doctor --json` < 50ms；大库 `finalize_on_parent_exit` 等待父进程退出后 O(1) 搬迁 < 4s（20×200ms 退避上限）。
- **极端条件（Rabbit Holes）**：
  - 1000+ 篇大库 / >2000 索引文件（触发 `is_heavy_cutover` 与退出后原子搬迁）、Windows 文件锁/Defender 占用（`rename_with_retry`）、`paperforge.json` JSON 损坏、跨卷移动（仅真 `EXDEV` 才回退 copy+remove）、540px / 680px 窄 Settings 面板（指标卡/操作行/回收站行零横向溢出）、中英双语、深浅双主题、Daemon 断连或中途崩溃恢复。
- **横向兄弟影响清单**：
  - 同源弹窗基类与确认原语：`PaperForgeModal`、`PaperForgeConfirmModal`、`PaperForgeOrphanModal`、`PaperForgeIssueDraftModal`、`PaperForgeUpgradeModal`、`VersionRestoreModal`（`views/version-restore-modal.ts`）。
  - 同源升级提示卡片：`views/asset-upgrade-card.ts`、Companion 升级横幅、`settings.ts` Library 门禁卡片。
  - 同源排他屏障消费方：`mcp.rs`、`brief.rs`、`main.rs`、`supervisor.rs`、`vault_world.rs`、`storage_ops.rs`。
  - 同源虚拟列表与隐藏类原语：`views/virtual-list.ts`、`styles.css` 尾部唯一 `.pf-is-hidden` 规则。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · 源码审计对账）

> 以下为 `8dc0a378` 真实源码逐行对账结果；`✅` 表示已通过源码核验，`[ ]` 均为已定位到精确 `file:line` 的真实开环缺陷（**7 项 P0 + 7 项 P1，共 14 项 `GAP-UPG-01` ～ `GAP-UPG-14`**）。

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与审计发现 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **Vault 归属探测与防误触门禁** | Tier1 强证据 + Tier2 有界探测，不误触非本插件库 | `✅` | `crates/paperforge-daemon/src/query_ops.rs:2291-2646`（注：损坏配置阻断与 `legacy_rel` 残留见 B2） |
| **B2** | **升级 Census / Apply / Heal / Refresh / Rollback 完整闭环** | 损坏 JSON 阻断不覆盖；备份与子目录搬迁 fail-closed；回滚双向还原；Heal 真实 `apply=true`；支持 `--quarantine-only` 与全量 Census | `[ ]` | **GAP-UPG-01 [P0]** (`query_ops.rs:2514, 2682-2698` 损坏 `paperforge.json` 未写入 `category_c_tamper: config.corrupt_json` 也未检 `db.file_locked`，致 `upgrade-modal.ts:476` 阻断卡永不触发；`query_ops.rs:3480-3510` 用 `unwrap_or_default()` **直接覆盖抹除损坏的 `paperforge.json`**；`3419-3443` 忽略备份目录/写盘失败继续迁移；`3539` `let _ = move_legacy_engine_subdir(...)` 丢弃 `indexes/exports/backups/cache/logs/state` 搬迁失败返回值仍报 `applied: true`；`3520-3528` 未校验 `prior_custom_sys_dir` 路径穿越)；**GAP-UPG-02 [P0]** (`query_ops.rs:3413-3443, 3685-3754` 备份与 `upgrade --rollback` 只还原 `paperforge.json` + `vault-manifest.json`，**不搬回 `indexes/ocr/trash` 等目录也不清 `.migration-journal.json`**，回滚必致脑裂；`3629` `handle_zero_python_upgrade_heal` 传 `apply=false` 仅干跑并丢弃返回值永远报 `healed: true`；`3669-3682` `upgrade --refresh-assets` 为纯空壳桩永远返回 `refreshed: 0`；`3358-3618` 完全忽略 `--quarantine-only`/`--quarantine-ids`/`--no-rebuild-db`，执行整库 apply 后让 `upgrade-modal.ts:1584` 误报已清理 N 项；`2748, 2770-2803` 永远返回 `fast_summary: true`、全零 `census` 和空 `cleanup_candidates`；`2603, 2660` 清除 `has_legacy_dir` 后漏清 `legacy_rel` 致 `standard_current` 仍生成搬迁项) |
| **B3** | **排他升级屏障与 Heavy Finalizer 闭环** | `apply`/`rollback`/`finalize` 全程持锁并取消活跃任务与 StorageOp；RAII 释放防 panic 死锁；Heavy 失败必重启 Obsidian | `[ ]` | **GAP-UPG-03 [P0]** (`main.rs:632` 仅 `upgrade.finalize_heavy_cutover` 获取 `exclusive_barrier`，而 `upgrade --apply` (`query_ops.rs:3358` / `kernel_router.rs:1002` / `supervisor.rs:3008`)、`upgrade --rollback` (`query_ops.rs:3685`)、`upgrade.finalize_on_parent_exit` (`main.rs:644`) **全部未加屏障**；`supervisor.rs:1089-1110` 只取消 `active_jobs` 未取消 `vault_world`/`activity_runtime` 活跃存储操作；`main.rs:632-634` 无 RAII Drop guard，panic 即永久锁库)；**GAP-UPG-08 [P1]** (`main.rs:1541-1579` `run_finalize_on_parent_exit` 在 Obsidian 已退出后若切分失败或 30s 超时直接 `process::exit(1)` **跳过 `relaunch_exe`**，把用户晾在桌面且无任何可见报错) |
| **B4** | **孤儿文献检测（`probe lineage`）与安全剪枝（`library.prune`）** | 读规范索引与 SQLite `papers`；返回完整元数据；实现 `library.prune` 并经 `TrashBatch` 可恢复移入回收站 | `[ ]` | **GAP-UPG-04 [P0]** (`probe_ops.rs:2814` 读错路径 `engine_dir.join("formal-library.json")` 而非 `engine_dir.join("indexes").join("formal-library.json")` 且完全忽略 SQLite `papers`，导致规范 v2 库 `active_keys` 恒空、`probe lineage` 永不检出孤儿；`2840` 仅返回 `{ key, title: key }` 缺失 `has_pdf`/`citation_key`/`authors`/`year`；`ops_misc.rs:687` 注册了 `library.prune` 但 `1061-1131` `try_handle_action_cli` 无匹配分支落入 `_ => None` -> `main.rs:1359` 返回 `UNSUPPORTED_COMMAND (exit 2)`，孤儿剪枝 100% 失败) |
| **B5** | **存储快照真源、`TrashBatch` 统一、`db_compact` 安全替换与路径白名单** | `storageSnapshot` 命中 `vault_world`；CLI 与 UI 共读 `TrashBatch`；`db_compact` 走影子校验回滚；`trash_move`/`trash_restore`/`backups_quarantine` 严守安全红线 | `[ ]` | **GAP-UPG-05 [P0]** (`paperforge-client.ts:3626` 校验 `parsed.engine === "rust_native"`，而 `vault_world.rs:245-311` 仅返回 `native_engine: true, native_engine_v2: true` 缺 `engine` 字段，致 `storageSnapshot()` 每次丢弃 live 快照回退 `storageReport()` 双倍扫盘；且 `storage_ops.rs:562-590` `read_trash_records` 盲区不识 `TrashBatch`，导致所有 UI 移入回收站的项目在刷新/重开及 CLI 中全部消失)；**GAP-UPG-06 [P0]** (`vault_world.rs:1521-1566` `db_compact` 未调用 `storage_ops.rs:2896` `db_compact_native`，无 `.write.lock`、无 WAL checkpoint 直接 `fs::copy` 易撕裂备份，并在原库直接 `VACUUM;` 无完整性/行数校验与回滚，违背弹窗承诺)；**GAP-UPG-07 [P0]** (`vault_world.rs:1336-1345` `trash_move` 漏保护 `indexes/paperforge.db*`、`vault-manifest.json` 及祖先目录 `indexes`/`ocr`/`ocr/<key>`/`backups`；`trash_engine.rs:927-931` `restore_entries` 无 Vault 边界校验且用 `exists()` 跟随符号链接、忽略 manifest 写回错；`vault_world.rs:281, 1258-1318` `backups_cleanup.eligible` 未校验 `heal_pending`/`heavy_cutover_pending`/`.migration-journal.json`/DB 存在且 `backups_quarantine` 完全跳过资格校验)；**GAP-UPG-09 [P1]** (`vault_world.rs:1250, 1311, 1389` 用 `targets.into_iter().take(mv)` 更新 Arena，部分失败即错删内存节点；`trash_engine.rs:116-137` 任意 rename 错即 copy+remove 易留重复副本；`vault_world.rs:941, 1404-1493` + `trash_engine.rs:563` checkpoint 窗口内 `items` 为空/`batch_dir` 为 `None` 致立即还原/清空静默空跑；`vault_world.rs:1158-1590` 线程 panic 永不 `finish_activity` 死锁子系统) |
| **B6** | **`doctor` / `repair` / `reconcile` 诊断与修复契约** | `repair --fix` 修完后返回 `ok: true, rc: 0`；`doctor` 检查 SQLite 完整性与升级状态且不混排硬编码语言/绝对路径 | `[ ]` | `ops_misc.rs:117-547` (`reconcile`) 与 `health_ops.rs:301-661` (`runtime-health`) 主体完备 `✅`；**GAP-UPG-10 [P1]** (`ops_misc.rs:1555-1588` + `paperforge-client.ts:4149-4158` `repair --fix` 在已修复全部问题后仍以修复前计数判定 `has_issues=true` 返回 `ok: false, exit_code: 1, VALIDATION_ERROR`，导致每次成功修复都被客户端抛错，且 `1384, 1516, 1543-1547` 忽略锁/写盘/SQL 错误仍累加 `rebuilt`；`health_ops.rs:772-820, 683-886` `build_doctor` 漏 `PRAGMA quick_check`、漏升级/迁移日志/屏障检查、硬编码中英混排分类名并暴露原始绝对路径) |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与审计发现 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **数据与状态闭环（含升级屏障 & 存储真源）** | 后台调度遵守升级屏障；`opBusy` 不死锁；不拿 CLI delta 归零整页；`barrier_active` 只读降级；Tab 6 维护区正确重绘 | `[ ]` | **GAP-UPG-03 [P0]** (`main.ts:3598-3608` `_startConvergenceTimer` 触发 `daemonTriggerAutoEmbed` 漏检 `_upgradePlanLoaded`/`needs_upgrade`/`heavy_cutover_pending`/`heal_pending`/`_hasUnmigratedLegacyLayoutSync`；`main.ts:1180-1182` 静默吞启动 `vaultUpgradePlan` 异常致 `_upgradePlanLoaded` 恒为 `false` 永久锁死自动同步；`main.ts:1222` 因后端恒返 `fast_summary: true` 致 `_countStaleLocalOcrAssets` 成死代码)；**GAP-UPG-11 [P1]** (`storage-explorer.ts:593-619` `storageOpStart` 返回 `{ ok: false }` 不抛错或守护进程断连时 `opBusy` 永久锁死，且 `603, 692` 对不可取消的 `db_compact` 仍显示取消按钮；`2463-2467` 将 CLI `storage_ops.rs:3356, 3443, 3486` 发出的局部 delta 传给 `applySnapshot()` 导致界面瞬间归零为 `0 B`；全文件未消费 `rep.barrier_active`)；**GAP-UPG-14 [P1]** (`settings.ts:2997` 仅判断 `activeTab === "storage"` 漏掉 `"kernel_storage"`，v2.1 Tab 6 全量计划拉回后永不重绘维护区；`settings-v21-layout.ts:4812` 重建本地索引后未刷新 Base/Storage/Upgrade 缓存且未判失活状态) |
| **F2** | **交互、焦点与弹窗防卡死闭环** | 忙态禁止所有关闭出口；空结果给明确反馈；确认回调异常不卡死弹窗；无障碍键位齐备 | `[ ]` | `modals.ts:64-246` 统一 `PaperForgeModal` 焦点陷阱、背景 `inert` 与返回焦点骨架完备 `✅`；**GAP-UPG-12 [P1]** (`modals.ts:571-577` `PaperForgeOrphanModal` 的「保留全部」按钮在 `_pruning` 时既不禁用也不判忙直接 `this.close()` 绕过 `canClose`，且无 `_closed` 守卫、部分失败不更新标题篇数、成功不刷新视图；`modals.ts:605-644` `checkOrphanState` 0 孤儿或无 client 时完全静默零反馈，且 `632-637` 丢弃 `has_pdf` 致全部孤儿误标「无 PDF」；`upgrade-modal.ts:560-576` 阻断卡 `retryBtn` 缺 `try/catch`、防连点与 `offsetWidth` 重排；`modals.ts:701-704` `PaperForgeConfirmModal` `_onConfirm` 同步抛错时跳过 `this.close()` 卡死弹窗)；**GAP-UPG-14 [P1]** (`storage-explorer.ts:1891` `.pf-storage-seg` 可点击 `<div>` 缺 `role="button"` / `tabindex="0"` / 键盘响应) |
| **F3** | **防御式布局、隐藏类与窄宽闭环** | 统一尾部 `.pf-is-hidden`；Tab 6 不误隐藏核心操作行；540px/680px 零溢出 | `[ ]` | **GAP-UPG-06 [P0]** (`styles.css:25816-25818` `[data-pf-testid="v21-panel-kernel-storage"] .pf-storage-opt-row:nth-child(2) { display: none; }` 直接把 Tab 6 的「优化检索数据库」整行藏掉)；**GAP-UPG-13 [P1]** (`storage-explorer.ts:280, 328, 1071, 1084, 1123, 1148` 对 `.pf-storage-dock-cancel` / `.pf-storage-tab-btn` / `.pf-storage-browser-list` / `.pf-storage-browser-empty` 使用无对应 CSS 规则的 `.is-hidden` 而非全局 `.pf-is-hidden`，导致目录浏览旧列表与加载/空/错态同时重叠渲染)；**GAP-UPG-14 [P1]** (`styles.css:10240-10244` `.pf-upgrade-metrics` 三列定格、`16271` `.pf-storage-opt-row`、`18595` `.pf-trash-group-row` 缺 `<=540px`/`<=680px` 折行栈叠适配) |
| **F4** | **错误与恢复闭环（含脱敏反馈）** | ERP 报错全映射、脱敏不误伤正常错误码、GitHub Issue URL 边界保护 | `[ ]` | `modals.ts:840-918` `buildRedactedDraft` 白名单品牌类型防路径泄漏骨架完备 `✅`；**GAP-UPG-14 [P1]** (`modals.ts:764` 宽泛 Base64 正则 `/[A-Za-z0-9+/]{20,}={0,2}/g` 会误杀 20+ 字符驼峰标识符/报错词；`1042` 未校验 `https://` 与 URL 长度上限；Tab 6 `settings-v21-layout.ts:4550-4858` 缺失 `doctor`/`repair`/`checkOrphanState` 入口且「升级库结构」藏在默认折叠的高级区) |
| **F5** | **文案与认知闭环（L3 零黑话）** | 双语一致、不误导用户（不可撤销 vs 回收站）、无技术术语泄漏 | `[ ]` | **GAP-UPG-04 [P0]** (`modals.ts:352-353` 孤儿确认文案宣称「永久移除、不可撤销」，与安全进回收站契约冲突)；**GAP-UPG-06 [P0]** (`storage-explorer.ts:2179` 承诺影子副本校验替换，而后端 `vault_world.rs:1548` 实际原地 `VACUUM`；`2147` 阈值 10MiB 与后端 `storage_ops.rs:2785` 8MiB+3% 不一致)；**GAP-UPG-10 [P1]** (`health_ops.rs:683-886` 诊断分类中英混排)；另 `settings.ts:3026` 残留 `workspace_registry` 内部词（仅在非 v21 遗留分支） |
| **F6** | **生命周期与虚拟列表清理** | 卸载 100% 释放监听、定时器与 `VirtualList` | `[ ]` | `settings.ts:14584` `hide()` 已调用 `_storageExplorerHandle?.destroy()` `✅`；`upgrade-modal.ts:346-360` `onClose()` 清理 `_progressTimer` 与 A11y `✅`；**GAP-UPG-13 [P1]** (`storage-explorer.ts:1088-1095` `browserVList` 闭包锁定首次目录 `maxBytes` 永不更新；`1493` 回收站展开明细每次重绘新建 `VirtualList` 未销毁旧实例；`2493-2510` `destroy()` 漏销毁 `browserVList` 与明细 `VirtualList`) |
| **F7** | **横向兄弟与矩阵对齐** | 同步核查 `VersionRestoreModal`、`asset-upgrade-card.ts` 及 `docs/DESIGN-AUDIT-MATRIX.md` | `[ ]` | 待 `GAP-UPG-01` ～ `GAP-UPG-14` 修复并跑通 L1/L2 后统一收口并更新矩阵 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 持续更新）

### 4.1 L1 机器下限（Automated Floor）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合静态预检（含 Spec/CSS/契约卫生） | `python3 -I scripts/preflight.py` | `[ ]` | 待本 Spec 全部 P0/P1 缺口修复后执行复验 |
| IPC 跨端路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[ ]` | 待补 `action run library.prune` 与 `storage.snapshot` `engine` 契约后复验 |
| Rust 核心测试与 Clippy | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | 待补：损坏 `paperforge.json` fail-closed、回滚搬回目录、全链路 `exclusive_barrier`、`probe lineage` 规范路径 + `library.prune` 入回收站、`vault_world` 调用 `db_compact_native`、`trash_move` 保护 `paperforge.db`、`trash_restore` 防越界、`TrashBatch` CLI 互通、`repair --fix` 返回 `rc=0` 回归用例 |
| 插件构建、Typecheck、Gallery、Vitest、Bench | `npm run build && npm run typecheck && npm run gallery && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[ ]` | 待补：`storageSnapshot` 命中 `vault_world`、`storage.updated` 忽略局部 delta、`opBusy` 错误释放、`.pf-is-hidden` 隐藏切态、`OrphanModal` 忙态禁关与 0 孤儿提示、Tab 6 `kernel_storage` 维护区重绘、自动建向量遵守升级屏障单测 |
| 真实 Chromium UI 混沌套件 | `python3 scripts/dev/run_all_ui_chaos.py` | `[ ]` | 待补：Settings Tab 6（`1440 / 680 / 540px` × Dark/Light）DB 优化行可见、目录浏览空态不与旧列表重叠、UpgradeModal/OrphanModal 窄屏零溢出断言 |
| 真实前后端 E2E 测试 | `python3 scripts/ci_real_e2e.py` | `[ ]` | 待补：合成 v1.5 老库 `plan -> apply -> heal -> rollback` 全链路 + 孤儿 `probe -> prune -> trash restore` E2E |

### 4.2 L2 真实 Chromium 像素与全链路体感上限（Visual Ceiling）

| 核验场景（表面 × 宽度 × 主题 × 关键状态） | 截图/证据标识 | 人工像素与交互核验结论 | 状态 |
| :--- | :--- | :--- | :-: |
| Settings Tab 6 存储浏览器（概览 + 浏览器 + 回收站）`1440 / 680 / 540px` × Dark/Light | `pending-fix-capture` | 待修 `GAP-UPG-06/11/13/14` 后核验 DB 优化行可见、长按清空稳定、空态无重影、窄屏零溢出 | `[ ]` |
| `PaperForgeUpgradeModal`（正常态 / 损坏配置阻断态 / 大库切分提示态）× Dark/Light | `pending-fix-capture` | 待修 `GAP-UPG-01/02/12` 后核验阻断卡触发、三列指标窄屏不挤爆、忙态防关闭 | `[ ]` |
| `PaperForgeOrphanModal`（默认未选 / 内联确认 / 部分失败重试）× Dark/Light | `pending-fix-capture` | 待修 `GAP-UPG-04/12` 后核验准确 PDF 徽标、回收站语义文案与部分失败原地重试 | `[ ]` |

### 4.3 真机待确认项（Beta 通道验证清单）
- **Windows 真机大库重目录切分（`>2000` 缓存文件）**：在存在 Defender 实时扫描与文件锁的 Windows 11 Obsidian 上执行 `upgrade --apply --defer-heavy-dirs` → `finalize_on_parent_exit`，验证 Obsidian 关闭后 `ocr/`/`trash/` 原子切入 `.paperforge/` 且 Obsidian 自动重开；并人为锁定目标目录注入失败，验证 Obsidian 仍被重新拉起且显示可恢复提示。
- **真实老库（v1.5 `System/PaperForge`）升级后一键回滚**：执行完整升级后再执行「回滚」，核验 `paperforge.json`、`vault-manifest.json`、`indexes/paperforge.db` 与 `ocr/` 全部无损回归原位且可正常搜索阅读。
- **跨设备/大库存储维护与回收站恢复**：在 500+ 篇真实库中执行页面缓存入回收站 → 点击「重新扫描」与重开 Settings 确认 `TrashBatch` 仍在 → 执行 CLI `paperforge trash list` 与 UI 数量一致 → 执行整批还原验证文件与 PDF 阅读完好。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

> 后续任意版本若发现本功能回归或提出二期增强，**必须直接从本文档出发并在下表追加 Revision**。

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0-audit` | 初建活文档 & 全量源码审计 | 以新闭环规范反向审计 Vault 升级迁移、孤儿文献清理、存储浏览器与诊断维护全链路 | 逐行对账定位 14 项真实开环缺陷（`GAP-UPG-01` ～ `GAP-UPG-14`），含 7 项 P0：① 损坏 `paperforge.json` 无阻断反被 `unwrap_or_default()` 抹除且备份/搬迁失败静默吞错；② 回滚不搬回目录致脑裂，且 `upgrade --heal` 仅干跑 `apply=false`、`--refresh-assets`/`--quarantine-only` 空壳/失灵；③ `upgrade --apply`/`--rollback` 未加 `exclusive_barrier` 且前端定时器漏检屏障仍触发自动建向量；④ `probe lineage` 读错 `formal-library.json` 路径且 `action run library.prune` 未实现导致孤儿检测与清理双双失效；⑤ `storageSnapshot` 因缺 `engine: "rust_native"` 恒弃 `vault_world` 回退旧报告且 `read_trash_records` 不识 `TrashBatch` 致回收站刷新即消失；⑥ `vault_world` `db_compact` 绕过安全影子替换且 `styles.css:25816` 藏掉 Tab 6 数据库优化行；⑦ `trash_move` 可移走活库 `paperforge.db`、`trash_restore` 无越界校验、`backups_quarantine` 缺资格守卫 | 已登记为本 Spec 阻断项并列明 Rust/Vitest/Chromium 回归清单，作为下一轮修复闭环唯一真源 | `pending-closure` |
