---
rfc_id: FS-2026-008A-vault-migration-barrier-and-rollback
title: "Vault 无损升级迁移 × 排他屏障与时光机回滚"
type: fullstack
tier: T3
status: verifying
owner: "PaperForge Core"
created: 2026-12-29
updated: 2026-12-30
target_version: "2.1.14"
pr_or_commit: "36ab6249"
related_rfcs:
  - XC-2026-002-cross-surface-state-ssot
  - XC-2026-003-storage-locks-atomic-io-recovery
  - XC-2026-004-daemon-dispatch-cancel-lifecycle
  - XC-2026-005-error-erp-honest-degradation
  - XC-2026-007-human-sovereign-notes-and-zotero-boundary
  - BE-2026-009A-daemon-ipc-transport-and-route-coverage
  - FS-2026-005A-settings-v21-tabs-and-config-mirror
  - FS-2026-008B-storage-explorer-trash-orphans-and-repair
  - FS-2026-008C-state-driven-vault-health-and-healing
contracts:
  - "RT-002"
  - "RT-009"
  - "RT-012"
  - "RT-013"
  - "RT-014"
  - "RT-016"
  - "LIB-009"
  - "LIB-010"
  - "STO-015"
---

# [FS] Vault 无损升级迁移 × 排他屏障与时光机回滚 活 RFC 与闭环设计文档

```yaml rfc-status
module: "升级与存储管理"
ceo_summary: "老库无损升级、排他屏障与失败回滚防越界已闭环；待 Windows Defender 下大库切分与回滚实机演练。"
stage: ci_green
owned_paths:
  - "crates/paperforge-daemon/src/storage_ops.rs"
  - "crates/paperforge-daemon/src/vault_world.rs"
release_gates:
  cuj_e2e: ["CUJ-11"]
  perf_budget: "大库切分走排他屏障与中断日志，支持一键回滚"
  upgrade_compat: "兼容 v1.5 老库识别且失败 apply 不写 v2"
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

> **文档角色**：PaperForge 老库归属识别、Census、双速无损升级迁移（`upgrade --plan/--apply/--heal/--refresh-assets/--rollback`）、大库退出后原子切目录（`finalize_on_parent_exit`）、全链路排他屏障（`exclusive_barrier`）与 `PaperForgeUpgradeModal` 的唯一权威原子 RFC。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)；源审计快照见 2026-12-29 Wave 1 审计归档快照（基线 `8dc0a378`）。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - 归属探测与 fail-closed 阻断（`config.corrupt_json` / `db.file_locked`）、`--quarantine-only`、`upgrade --heal` 真实 `apply=true`、`ExclusiveBarrierGuard` RAII 排他屏障（取消活跃 Job + StorageOp，panic 自动释放）与 `run_finalize_on_parent_exit` 失败仍强拉恢复 Obsidian；
  - 前端自动向量定时器遵守升级屏障（`main.ts` `_startConvergenceTimer`）、Settings Tab 6 `kernel_storage` 重绘、阻断卡 `retryBtn` 防连点/回滚内联重试及 `.pf-upgrade-metrics` 容器查询折行（`styles.css:10264-10280`）；自动化门禁：Rust Daemon **336/336** + Reconstruct **18/18**、Vitest **112 文件 / 1,471**、Chromium UI chaos `4/4`、Preflight **12/12 PASS**、IPC **87 CLI / 58 RPC / 2 job** 全绿。
- **✅ Loop 2 源码深审发现与修复闭环（3 项已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P1]** `crates/paperforge-daemon/src/query_ops.rs:4219-4331`：`upgrade --rollback` 现已强制校验 `src_rel`/`dst_rel` 仅含 `Component::Normal` 且最近已存在祖先在 `vault_root` 内；且任一 `moved_dirs` 还原报错即立即中止回滚，绝不覆写 `paperforge.json`/`vault-manifest.json` 制造配置脑裂。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P1]** `crates/paperforge-daemon/src/query_ops.rs:3320-3522`：`finalize_heavy_cutover_native` 成功搬迁 `ocr`/`trash` 后现已自动追加写入最新 `rollback-meta.json` 的 `moved_dirs`，保障大库一键回滚完整归位。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P1]** `crates/paperforge-daemon/src/query_ops.rs:4020-4075`：`upgrade --apply` 当 `!errors.is_empty()` 时不再写入 `layout_version: 2, heal_pending: false`，杜绝部分失败误导后续 `upgrade --plan`。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - `[ ] 真机物理验收项`：Windows 11 大库（`>2000` 缓存文件）在 Defender 实时扫描下验证 `defer-heavy-dirs` → `finalize_on_parent_exit` 与失败注入后仍自动重开 Obsidian；真实 v1.5 `System/PaperForge` 老库升级后再一键回滚并验证无损回归原位。
  - **有意不做（Non-Goals / 延后边界）**：不恢复已退役 Python 运行时路径（ADR-024）；孤儿清理、存储浏览器与 `TrashBatch` 归属 `FS-2026-008B`。

---

## 一、背景、产品目标与单一职责边界（Stage 0）

### 1.1 端到端用户痛点与闭环目标
- **真实卡点**：
  1. **防误接管与损坏配置 fail-closed**：从 v1.x 老版升级到 v2.1 `.paperforge/` 隐藏布局时，绝不能误接管用户的非 PaperForge 普通笔记库；如果 `paperforge.json` 损坏或 `paperforge.db` 被锁，必须明确阻断并保留原文件，严禁 `unwrap_or_default()` 抹除配置。
  2. **排他屏障与大库切分安全**：大库（数万页面缓存）需重开 Obsidian 完成 O(1) 原子切目录时，失败或超时也必须重新拉起 Obsidian 而不能把用户关死在桌面；升级与回滚全链路必须持 RAII `exclusive_barrier` 并同时取消活跃 Job 与活跃 StorageOp，前端后台定时器必须遵守屏障。
  3. **一键回滚绝不脑裂**：点击「一键回滚」必须把配置文件、`vault-manifest.json` 与已搬迁目录（`indexes`/`ocr`/`trash` 等）完整双向还原并清理 `.migration-journal.json`，不能留下配置指向旧目录而数据库滞留新目录的脑裂现场。
- **端到端闭环体验目标**：从启动探测 → 非阻塞横幅 → `UpgradeModal` 升级（普通库 `apply` + 真实 `upgrade.heal`，大库 `defer-heavy-dirs` + `finalize_on_parent_exit`）到一键回滚，全流程 fail-closed、零静默吞错、最终收敛至 `standard_current`。

### 1.2 范围、非目标与引用的 XC 契约
- **In Scope（前端 / 后端）**：
  - 后端（`crates/paperforge-daemon/src/`）：`crates/paperforge-daemon/src/query_ops.rs`（归属探测、Census、`upgrade --plan/--apply/--heal/--refresh-assets/--rollback`）、`crates/paperforge-daemon/src/main.rs`（`upgrade.finalize_heavy_cutover`、`upgrade.finalize_on_parent_exit`、`exclusive_barrier`）、`crates/paperforge-daemon/src/supervisor.rs`（排他屏障取消范围）、`crates/paperforge-daemon/src/kernel_router.rs`。
  - 前端（`paperforge/plugin/src/`）：`views/upgrade-modal.ts`、`views/asset-upgrade-card.ts`、`paperforge/plugin/src/main.ts`（`refreshUpgradePlan`、`_startConvergenceTimer` 屏障守卫）、`paperforge/plugin/src/settings.ts`（`activeTab === "kernel_storage"` 维护区重绘）、`paperforge/plugin/src/settings-v21-layout.ts`（Tab 6 升级入口可见性）、`paperforge/plugin/styles.css`（`.pf-upgrade-metrics`）。
- **Non-Goals**：
  - 孤儿文献检测与剪枝、存储浏览器、`TrashBatch` 回收站、`db_compact` 与 `doctor`/`repair`/`reconcile` 拆归 [FS-2026-008B](FS-2026-008B-storage-explorer-trash-orphans-and-repair.md)。
  - 不恢复已退役的 Python 运行时路径（ADR-024）。
- **引用的跨切面 / 仲裁契约（`XC-*`）**：
  - [XC-2026-003](XC-2026-003-storage-locks-atomic-io-recovery.md)：`exclusive_barrier` 排他锁、RAII Drop Guard、fail-closed 回滚快照与符号链接/路径穿越防逃逸。
  - [XC-2026-004](XC-2026-004-daemon-dispatch-cancel-lifecycle.md)：`upgrade.heal` 异步提交、取消活跃 Job / StorageOp 与子进程退出后切目录生命周期。
  - [XC-2026-007](XC-2026-007-human-sovereign-notes-and-zotero-boundary.md)：升级迁移 100% 保留用户 Markdown 笔记正文、人工批注、Zotero 外部库、OS Keyring 凭据、`data.json` 与 `backups/legacy-conflicts/` 同名冲突留存。

---

## 二、外环：端到端业务闭环与跨端唯一契约（Stage 1 · 开工前冻结）

### 2.1 端到端面包板与时序流

```mermaid
sequenceDiagram
    participant U as 研究者 (UI)
    participant P as Plugin (main.ts / upgrade-modal.ts)
    participant D as Rust Daemon (main / supervisor / query_ops)
    participant FS as Vault FS (.paperforge / paperforge.json)
    U->>P: 启动加载 / 点击升级横幅 / 命令面板触发
    P->>D: upgrade --plan --json [--fast-summary]
    D->>FS: Tier1 强证据 + Tier2 有界探测 + 损坏/锁阻断检查
    D-->>P: provenance + census + category_a/b/c + is_heavy_cutover
    alt fresh_or_foreign 或 standard_current
        P-->>U: 零打扰，不弹窗不展示横幅
    else veteran_legacy / veteran_rescue
        P-->>U: 非阻塞升级横幅 -> 打开 UpgradeModal -> 确认「立即无损升级」
        P->>D: upgrade --apply --fast-cutover [--defer-heavy-dirs]
        D->>D: acquire_exclusive_barrier (RAII Drop Guard，取消活跃 Job + StorageOp)
        D->>FS: fail-closed 完整快照 -> 迁配置 v2 -> 搬子目录 -> 写 vault-manifest
        alt 普通库
            D-->>P: applied=true, heavy_cutover_pending=false
            P->>D: job.submit(upgrade.heal) 真实 apply=true 对账修复
        else 大库 (heavy_cutover_pending=true)
            P->>P: 保存 system_dir + 清空当前 Vault IndexedDB 缓存
            P->>D: RPC upgrade.finalize_on_parent_exit (parent_pid, relaunch)
            P->>P: 关闭 Obsidian 窗口
            D->>FS: 等父进程退出 -> O(1) rename ocr/trash -> 清 pending -> 成败均重启 Obsidian
        end
    end
```

- **入口与防呆清单**：
  - 启动后台 `refreshUpgradePlan({ fast: true })`、Companion/Settings 顶部非阻塞横幅、Library 卡片升级门禁、Tab 6 维护区、命令面板 `paperforge-vault-upgrade`。当 `_upgradeModalOpen === true` 或 `fresh_or_foreign` / `standard_current` 时禁止重复弹出。
  - 发现 `config.corrupt_json` 或 `db.file_locked` 时，升级弹窗展示阻断卡片 + 「重新检测」按钮（防连点 + `try/catch`）；`upgrade_applying` 期间禁用所有关闭出口。
  - **终态收敛保证**：`upgrade --apply` 收敛到 `standard_current`（`heal_pending=false`、`heavy_cutover_pending=false`、`layout_version=2`）；`upgrade --rollback` 完整还原配置、manifest 与已搬迁目录并清理 `.migration-journal.json`。

### 2.2 前后端唯一共享状态机（SSOT）

| 规范状态枚举 | 判定条件 | L3 中文/英文显示 | 允许动作 | 下一流转状态 |
| :--- | :--- | :--- | :--- | :--- |
| `fresh_or_foreign` | Tier1 与 Tier2 均无 PaperForge 证据（绝不误触普通库） | （静默隐藏） | 正常初始化向导 | `standard_current` |
| `standard_current` | `layout_version >= 2`、`system_dir == .paperforge`、无残留老目录/无 `heavy_cutover_pending`/无 `config.migrate_v2` | 库结构已是最新 | 后台维护、可选清理/回滚（有备份时） | `standard_current` / `rollback_running` |
| `veteran_legacy` / `veteran_rescue` | 检测到老引擎目录 / v1 `paperforge.json` / 缺 `vault-manifest.json` / `heavy_cutover_pending=true` / Tier2 笔记特征 | 可无损升级库结构 | 查看详情、暂缓本会话、打开升级弹窗（阻断自动同步与自动建向量） | `upgrade_blocked` / `upgrade_applying` |
| `upgrade_blocked` | `category_c_tamper` 含 `config.corrupt_json` 或 `db.file_locked` | 需先解决阻塞项 | 重新检测、打开文件排查（主按钮禁用并抖动提示） | `veteran_legacy` / `upgrade_applying` |
| `upgrade_applying` | 已获取 `exclusive_barrier`，备份→迁配置→搬目录→写 manifest | 正在无损迁移… | 禁止关闭弹窗（Esc/遮罩拦截提示）、等待完成 | `heavy_cutover_arming` / `upgrade_healing` / `upgrade_failed` |
| `heavy_cutover_arming` | `heavy_cutover_pending=true`，保存配置→清 IndexedDB→拉起退出后搬迁助手 | 准备重启完成迁移… | 失败保留窗口重试；成功自动关闭并重启 Obsidian | `standard_current` / `upgrade_failed` |
| `upgrade_healing` | `apply` 已提交，`upgrade.heal` 后台执行真实 `reconcile(apply=true)` 与派生修复 | 后台修复索引中… | 查看进度条（阅读/批注保持解锁） | `standard_current` / `upgrade_failed` |
| `rollback_running` | 已获取 `exclusive_barrier`，从最新 `upgrade-*` 快照还原配置、manifest 与已搬迁目录 | 正在回滚到升级前… | 等待完成（禁止并发读写） | `veteran_legacy` / `rollback_failed` |
| `upgrade_failed` / `rollback_failed` | 任意步骤失败且记录结构化错误 | 迁移未完成，可重试 | 保留原数据、查看原因、重试剩余步骤或回滚 | `upgrade_applying` / `rollback_running` |

### 2.3 跨端 IPC / RPC 路由与错误码契约

| RPC / CLI 路由 | 调度模型（遵守 `XC-2026-004`） | 请求 / 响应 Schema | 注册状态 |
| :--- | :--- | :--- | :-: |
| `upgrade --plan --json` | Immediate | `--fast-summary?` → `{ ok, data: { fast_summary, provenance, manifest_state, rollback_available, census, summary, category_a_auto, category_b_reconfig, category_c_tamper, cleanup_candidates, ocr_engine_upgrades } }` | `[x]` |
| `upgrade --apply --json` | Immediate（持 `exclusive_barrier`） | `--fast-cutover? --defer-heavy-dirs? --quarantine-only? --quarantine-ids? --no-rebuild-db? --zotero-source-mode? --zotero-selected-collections? --zotero-data-dir?` → `{ ok, data: { applied, errors[], fast_cutover, heavy_cutover_pending, manifest_written, migrated_config, moved_legacy_items[], preserved_conflicts[], backup_dir, executed_steps[] } }` | `[x]` |
| `upgrade --heal --json` / `job.submit("upgrade.heal")` | Deferred / Stream | `--backfill-ocr? --page-cache-audit-only? --priority-key? --limit?` → `{ ok, data: { healed, processed_workspaces, backfilled_ocr, reconciled, page_cache_audit_only, errors[] } }` + NDJSON `progress/result` | `[x]` |
| `upgrade --refresh-assets --json` | Immediate | `--limit?` → `{ ok, data: { refreshed, skipped, errors[] } }` | `[x]` |
| `upgrade --rollback --json` | Immediate（持 `exclusive_barrier`） | 无 → `{ ok, data: { rolled_back, restored_from, restored_files[], restored_dirs[], reason?, errors[] } }` | `[x]` |
| `upgrade.finalize_heavy_cutover` (RPC) | Immediate（持 `exclusive_barrier`） | `{ legacy_dir?: string }` → `{ ok, moved[], fallback_needed, fallback_used, legacy_conflicts_count, legacy_conflicts_preserved }` | `[x]` |
| `upgrade.finalize_on_parent_exit` (RPC) | Immediate（Arm 后独立进程） | `{ parent_pid: number, legacy_dir?: string, relaunch_exe?: string, relaunch_uri?: string }` → `{ ok, armed: boolean, parent_pid: number }` | `[x]` |

- **错误码 → ERP 恢复映射**（遵守 `XC-2026-005`）：
  - `VAULT_UPGRADE_BARRIER_ACTIVE` → Banner / Toast（持久） → 「正在进行库结构迁移，当前写入已暂时锁定，原数据安全无损。」 → 「等待完成后重试」。
  - `CONFIG_CORRUPT` / `config.corrupt_json` → UpgradeModal 阻断卡片 → 「配置文件格式损坏，为避免覆盖旧设置已暂停升级。」 → 「重新检测」。
  - `db.file_locked` → UpgradeModal 阻断卡片 → 「检索数据库正被占用，关闭冲突程序后即可继续迁移。」 → 「重新检测」。
  - `ROLLBACK_UNAVAILABLE` → Notice（8s） → 「未找到可回滚的升级快照，当前文献库未被修改。」 → 「查看存储浏览器」。
- **跨表面同步与三轴预算**（遵守 `XC-2026-002` / `XC-2026-003`）：
  - **兼容**：老版本（`System/PaperForge`、`99_System/PaperForge`、自定义 `system_dir`、v1 `paperforge.json`）升级到 v2.1 `.paperforge/` 100% 保留未知配置键、OS Keyring 凭据、`data.json`、Markdown 正文、批注库及 `backups/legacy-conflicts/`。
  - **存储**：回滚快照仅增量备份元数据与目录映射（O(1) 同卷 `rename` 实现双向可逆）。
  - **耗时**：`upgrade --plan --fast-summary` `< 15ms`；`upgrade --apply --fast-cutover` 同卷 rename `< 2s`；`finalize_on_parent_exit` 等父进程退出后 O(1) 搬迁 `< 4s`（20×200ms 退避上限）。
  - **横向兄弟影响**：`views/asset-upgrade-card.ts`、Companion 升级横幅、`paperforge/plugin/src/settings.ts` Library 门禁卡片；屏障消费方 `crates/paperforge-daemon/src/mcp.rs`、`crates/paperforge-daemon/src/brief.rs`、`crates/paperforge-daemon/src/main.rs`、`crates/paperforge-daemon/src/supervisor.rs`、`crates/paperforge-daemon/src/vault_world.rs`、`crates/paperforge-daemon/src/storage_ops.rs`（后二者详情见 `FS-2026-008B`）。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · 实时同步）

> 基于 `8dc0a378` 源码逐行审计；对应 `GAP-UPG-01/02/03/08` 及 `GAP-UPG-12/14` 升级切片。

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **归属探测、fail-closed 迁移、回滚与 Heal/Refresh** | 损坏 JSON 阻断不覆盖；备份与子目录搬迁 fail-closed；回滚双向还原；Heal 真实 `apply=true`；支持 `--quarantine-only` 与全量 Census | `[x]` | ✅ **GAP-UPG-01 / 02 已闭环**：`crates/paperforge-daemon/src/query_ops.rs:2889` 发射 `config.corrupt_json`；`3587, 3625-3636` 支持 `--quarantine-only`；`3881-3948` 传播 `move_legacy_engine_subdir` 错误并记录 `moved_dirs` 至 `rollback-meta.json`；`4077` 实现 `handle_zero_python_upgrade_refresh_assets`；`4137` 回滚对称还原 `moved_dirs` 并清理 `.migration-journal.json`；`upgrade --heal` 执行 `apply=true`；清除 stale `legacy_rel`（`325/325` Rust 单测通过）。 |
| **B2** | **全链路排他屏障与 Heavy Finalizer** | `apply`/`rollback`/`finalize` 全程持锁；RAII 释放防 panic 死锁；取消活跃 Job 与 StorageOp；Heavy 失败必重启 Obsidian | `[x]` | ✅ **GAP-UPG-03 / GAP-UPG-08 已闭环**：`crates/paperforge-daemon/src/supervisor.rs:636-646, 1107-1144` 新增 RAII `ExclusiveBarrierGuard`（获取时取消活跃 `vault_world` storage op + 并行 job cancel；单测 `exclusive_barrier_guard_releases_on_drop_and_panic` PASS）；`crates/paperforge-daemon/src/main.rs`（`upgrade.finalize_heavy_cutover`）与 `crates/paperforge-daemon/src/kernel_router.rs:1024-1039`（`upgrade --apply`/`--rollback`）已接入屏障；`crates/paperforge-daemon/src/main.rs` `run_finalize_on_parent_exit` 遇 `finalize_failure` 时改为先记录日志并强制拉起 `relaunch_exe` 恢复 Obsidian 宿主，再以 exit `1` 退出（30s 等待超时场景宿主仍在运行，不重复拉起第二实例）。 |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **前端升级屏障、Tab 6 维护区重绘与 Plan 异常** | 自动同步/建向量遵守升级屏障；启动 plan 异常不永久锁死；`kernel_storage` 触发重绘 | `[x]` | ✅ **GAP-UPG-03（前端屏障）已闭环**：`paperforge/plugin/src/main.ts` `_startConvergenceTimer` 在 `!_upgradePlanLoaded`、`_upgradeModalOpen`、`provenance.needs_upgrade`、`manifest_state.heavy_cutover_pending`、`manifest_state.heal_pending` 或 `_hasUnmigratedLegacyLayoutSync` 期间跳过 `daemonTriggerAutoEmbed()`（`wave2-settings-upgrade-closed-loop.test.ts`）。<br>✅ **GAP-UPG-14（Tab 6 重绘）已闭环**：`paperforge/plugin/src/settings.ts` 兼容 `activeTab === "storage" || activeTab === "kernel_storage"` 并移除内部词 `workspace_registry`。 |
| **F2** | **阻断卡交互、窄屏指标布局与生命周期清理** | `retryBtn` 防连点与 `try/catch`；三列指标 `<=540px`/`<=680px` 栈叠适配；关闭清理定时器 | `[x]` | ✅ **GAP-UPG-12 已闭环**：`paperforge/plugin/src/views/upgrade-modal.ts:555-588, 1650-1730` 阻断卡 `retryBtn` 已加 `disabled` 防连点、`try/catch/finally` 与 `void card.offsetWidth` 重排，并新增回滚内联重试按钮；`paperforge/plugin/styles.css:10264-10280` 已为 `.pf-upgrade-metrics` 补齐 `@container pf-upgrade-modal (max-width: 540px)` 与 `@media (max-width: 540px)` 自适应折行。 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[x]` | ✅ `9/9` preflight + `check_closed_loop_hygiene.py`（31 RFC / 73 双向互链）全绿 |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[x]` | ✅ `87 CLI / 50 RPC / 2 job` 全绿 |
| Rust Clippy & 全量测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[x]` | ✅ `325/325` Rust 单测全绿（含 `exclusive_barrier_guard_releases_on_drop_and_panic`、`finalize_on_parent_exit_validation_rejects_escapes_and_non_obsidian_exe`、`query_ops` 升级/回滚/refresh-assets） |
| 插件构建、Typecheck、Vitest、Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[x]` | ✅ `1,467/1,467` Vitest 全绿（含 `wave2-settings-upgrade-closed-loop.test.ts`、`upgrade-ux`、`real-upgrade-decision-tree`） |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `[x]` | ✅ `4/4` Chromium UI 混沌套件全绿 |

- **真机待确认项**（保持 `[ ]` 未在真机完成）：`[ ]` Windows 11 大库（`>2000` 缓存文件）在 Defender 实时扫描下验证 `defer-heavy-dirs` → `finalize_on_parent_exit` 与失败注入后仍自动重开 Obsidian；`[ ]` 真实 v1.5 `System/PaperForge` 老库升级后再一键回滚并验证无损回归原位。

### 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实证锚点与审查结论 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | ✅ 已闭环 | `ExclusiveBarrierGuard`（`supervisor.rs:1107-1155`）RAII 持有屏障并在获取时取消活跃 Job 与 StorageOp，全局 CLI（`main.rs:1532`）与 `storage.op.start`（`main.rs:669`）均拦截写入；前端 `_startConvergenceTimer` 遵守升级屏障。 |
| **2. 异常 / 坏数据 / 降级回退** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | 损坏 `paperforge.json` 发 `config.corrupt_json` 阻断、`finalize_on_parent_exit` 失败仍重拉 Obsidian；`query_ops.rs:3320-3522, 4020-4075, 4219-4331` 已补齐：部分失败不写 `layout_version: 2`、目录回滚遇错中止防配置脑裂、heavy cutover 补记 `moved_dirs`。 |
| **3. Windows 平台专项风险** | 🧪 待真机验 | `require_space` + `rename_with_retry` + 300ms 句柄释放沉降 + `DETACHED_PROCESS` 重拉已就位；Windows Defender 实时扫描下大库切分与失败注入待真机实测。 |
| **4. 规模 / 内存 / 性能边界** | ✅ 已闭环 | `--fast-summary` 跳过重目录统计（`<15ms`）；大库 `--defer-heavy-dirs` 推迟至退出后 O(1) 同卷 `rename` 搬迁 `ocr`/`trash`。 |
| **5. UX / CJK / IME / 键盘 / 诚实文案** | ✅ 已闭环 | 阻断卡 `retryBtn` 防连点、`upgrade_applying` 锁关闭出口、`.pf-upgrade-metrics` 容器查询折行（`styles.css:10264-10280`）、`fresh_or_foreign` 普通库零打扰。 |
| **6. 安全 / 边界 / 隐私隔离** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `finalize_on_parent_exit` 校验合法 Obsidian 可执行文件与 `legacy_dir` 边界；`query_ops.rs:4219-4331` `upgrade --rollback` 已对 `src_rel`/`dst_rel` 强制校验 `Component::Normal` 与最近祖先归属 `vault_root`。 |

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 初建活 RFC（拆自 2026-12-29 Wave 1 审计归档快照） | 按单一原子职责将 Vault 升级迁移、排他屏障与回滚拆出为独立 `FS-2026-008A` | 完整继承 `8dc0a378` 审计中的对应切片（`GAP-UPG-01/02/03/08` 及 `GAP-UPG-12/14` 升级部分）与全部 `file:line` 锚点 | 待实现切片认领并补齐 Rust / Vitest / Chromium / E2E 回归 | `22bea4ea` |
| 2026-12-29 | `v1.1-wave2` | Wave 2 闭环收口（`in_progress` → `verifying`） | 闭环 `GAP-UPG-01/02/03/08/12/14` 全部代码缺口 | 后端补 `config.corrupt_json`、`--quarantine-only`、`moved_dirs` 对称回滚、`refresh-assets`、`ExclusiveBarrierGuard` 及 `crates/paperforge-daemon/src/main.rs` 失败仍重拉 Obsidian；前端补自动向量升级屏障、`kernel_storage` 重绘与阻断卡 `retryBtn` 防连点；保留真机 Windows 项 `[ ]` | `325/325` Rust 单测、`1,467/1,467` Vitest、`4/4` Chromium UI 混沌、`9/9` preflight、`87 CLI / 50 RPC / 2 job` IPC 门禁 | `22bea4ea` |
| 2026-12-30 | `v1.2-loop2` | Loop 2 源码深审与盲区建档 | 逐行核查 `query_ops.rs`/`main.rs`/`supervisor.rs`/`styles.css` 迁移与回滚原子边界 | 新增 `## 0` 闭环总览与 6 维审查清单；同步确认 `.pf-upgrade-metrics` 已具备容器查询折行；定位 `query_ops.rs:3266-3470, 3947-3970, 4137-4210` 三处回滚/部分失败脑裂与 `orig_src` 越界盲区 | 已全部于 `v1.3-loop2-closed` 修复并单测覆盖 | `36ab6249` |
| 2026-12-30 | `v1.3-loop2-closed` | Loop 2 盲区修复闭环 | 关闭回滚越界/脑裂、heavy cutover 漏记与部分失败写 v2 manifest 3 项 P1 盲区 | `query_ops.rs:3320-3522, 4020-4075, 4219-4331` 落地修复并补单测 | Rust Daemon **336/336** + Reconstruct **18/18** + Vitest **112 文件 / 1,471** + Preflight **12/12** + IPC **87 CLI / 58 RPC / 2 job** 全绿 | `working-tree` |
