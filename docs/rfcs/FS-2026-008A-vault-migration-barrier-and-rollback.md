---
rfc_id: FS-2026-008A-vault-migration-barrier-and-rollback
title: "Vault 无损升级迁移 × 排他屏障与时光机回滚"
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
  - XC-2026-004-daemon-dispatch-cancel-lifecycle
  - XC-2026-007-human-sovereign-notes-and-zotero-boundary
  - FS-2026-008B-storage-explorer-trash-orphans-and-repair
contracts:
  - "RT-002"
  - "RT-009"
  - "RT-012"
  - "RT-013"
  - "RT-014"
  - "RT-016"
  - "LIB-009"
  - "LIB-010"
---

# [FS] Vault 无损升级迁移 × 排他屏障与时光机回滚 活 RFC 与闭环设计文档

> **文档角色**：PaperForge 老库归属识别、Census、双速无损升级迁移（`upgrade --plan/--apply/--heal/--refresh-assets/--rollback`）、大库退出后原子切目录（`finalize_on_parent_exit`）、全链路排他屏障（`exclusive_barrier`）与 `PaperForgeUpgradeModal` 的唯一权威原子 RFC。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)；源审计快照见 `PF-20261229-fs-vault-upgrade-storage-maintenance.md`（基线 `8dc0a378`）。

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
  - 后端（`crates/paperforge-daemon/src/`）：`query_ops.rs`（归属探测、Census、`upgrade --plan/--apply/--heal/--refresh-assets/--rollback`）、`main.rs`（`upgrade.finalize_heavy_cutover`、`upgrade.finalize_on_parent_exit`、`exclusive_barrier`）、`supervisor.rs`（排他屏障取消范围）、`kernel_router.rs`。
  - 前端（`paperforge/plugin/src/`）：`views/upgrade-modal.ts`、`views/asset-upgrade-card.ts`、`main.ts`（`refreshUpgradePlan`、`_startConvergenceTimer` 屏障守卫）、`settings.ts`（`activeTab === "kernel_storage"` 维护区重绘）、`settings-v21-layout.ts`（Tab 6 升级入口可见性）、`styles.css`（`.pf-upgrade-metrics`）。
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
  - **横向兄弟影响**：`views/asset-upgrade-card.ts`、Companion 升级横幅、`settings.ts` Library 门禁卡片；屏障消费方 `mcp.rs`、`brief.rs`、`main.rs`、`supervisor.rs`、`vault_world.rs`、`storage_ops.rs`（后二者详情见 `FS-2026-008B`）。

---

## 三、中环：前后端闭环实时落地台账（Stage 2 · 实时同步）

> 基于 `8dc0a378` 源码逐行审计；对应 `GAP-UPG-01/02/03/08` 及 `GAP-UPG-12/14` 升级切片。

### 3.1 后端与跨端契约落地
| # | 后端/契约维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **B1** | **归属探测、fail-closed 迁移、回滚与 Heal/Refresh** | 损坏 JSON 阻断不覆盖；备份与子目录搬迁 fail-closed；回滚双向还原；Heal 真实 `apply=true`；支持 `--quarantine-only` 与全量 Census | `[ ]` | **已落地**：Tier1/Tier2 归属探测主体完备 (`query_ops.rs:2291-2646`)。<br>**GAP-UPG-01 (P0)**：`query_ops.rs:2514, 2682-2698` 损坏 `paperforge.json` 未写入 `category_c_tamper: config.corrupt_json` 也未检 `db.file_locked`，致 `upgrade-modal.ts:476` 阻断卡永不触发；`query_ops.rs:3480-3510` 用 `unwrap_or_default()` **直接覆盖抹除损坏的 `paperforge.json`**；`3419-3443` 忽略备份目录/写盘失败继续迁移；`3539` `let _ = move_legacy_engine_subdir(...)` 丢弃 `indexes/exports/backups/cache/logs/state` 搬迁失败返回值仍报 `applied: true`；`3520-3528` 未校验 `prior_custom_sys_dir` 路径穿越。<br>**GAP-UPG-02 (P0)**：`query_ops.rs:3413-3443, 3685-3754` 备份与 `upgrade --rollback` 只还原 `paperforge.json` + `vault-manifest.json`，**不搬回 `indexes/ocr/trash` 等目录也不清 `.migration-journal.json`**，回滚必致脑裂；`3629` `handle_zero_python_upgrade_heal` 传 `apply=false` 仅干跑并丢弃返回值永远报 `healed: true`；`3669-3682` `upgrade --refresh-assets` 为纯空壳桩永远返回 `refreshed: 0`；`3358-3618` 完全忽略 `--quarantine-only`/`--quarantine-ids`/`--no-rebuild-db`，执行整库 apply 后让 `upgrade-modal.ts:1584` 误报已清理 N 项；`2748, 2770-2803` 永远返回 `fast_summary: true`、全零 `census` 和空 `cleanup_candidates`；`2603, 2660` 清除 `has_legacy_dir` 后漏清 `legacy_rel` 致 `standard_current` 仍生成搬迁项。 |
| **B2** | **全链路排他屏障与 Heavy Finalizer** | `apply`/`rollback`/`finalize` 全程持锁；RAII 释放防 panic 死锁；取消活跃 Job 与 StorageOp；Heavy 失败必重启 Obsidian | `[ ]` | **GAP-UPG-03 (P0)**：`main.rs:632` 仅 `upgrade.finalize_heavy_cutover` 获取 `exclusive_barrier`，而 `upgrade --apply` (`query_ops.rs:3358` / `kernel_router.rs:1002` / `supervisor.rs:3008`)、`upgrade --rollback` (`query_ops.rs:3685`)、`upgrade.finalize_on_parent_exit` (`main.rs:644`) **全部未加屏障**；`supervisor.rs:1089-1110` 只取消 `active_jobs` 未取消 `vault_world`/`activity_runtime` 活跃存储操作；`main.rs:632-634` 无 RAII Drop guard，panic 即永久锁库。<br>**GAP-UPG-08 (P1)**：`main.rs:1541-1579` `run_finalize_on_parent_exit` 在 Obsidian 已退出后若切分失败或 30s 超时直接 `process::exit(1)` **跳过 `relaunch_exe`**，把用户晾在桌面且无任何可见报错。 |

### 3.2 前端七维组件完备契约落地
| # | 前端闭环维度 | 关键核验点 | 状态 | 源码锚点与说明 |
| :-: | :--- | :--- | :-: | :--- |
| **F1** | **前端升级屏障、Tab 6 维护区重绘与 Plan 异常** | 自动同步/建向量遵守升级屏障；启动 plan 异常不永久锁死；`kernel_storage` 触发重绘 | `[ ]` | **GAP-UPG-03 (P0·前端屏障)**：`main.ts:3598-3608` `_startConvergenceTimer` 触发 `daemonTriggerAutoEmbed` 漏检 `_upgradePlanLoaded`/`needs_upgrade`/`heavy_cutover_pending`/`heal_pending`/`_hasUnmigratedLegacyLayoutSync`；`main.ts:1180-1182` 静默吞启动 `vaultUpgradePlan` 异常致 `_upgradePlanLoaded` 恒为 `false` 永久锁死自动同步；`main.ts:1222` 因后端恒返 `fast_summary: true` 致 `_countStaleLocalOcrAssets` 成死代码。<br>**GAP-UPG-14 (P1·Tab 6 升级入口与重绘)**：`settings.ts:2997` 仅判断 `activeTab === "storage"` 漏掉 `"kernel_storage"`，v2.1 Tab 6 全量计划拉回后永不重绘维护区；`settings.ts:3026` 遗留分支残留 `workspace_registry` 内部词；`settings-v21-layout.ts:4550-4858` 将「升级库结构」藏在默认折叠的高级区。 |
| **F2** | **阻断卡交互、窄屏指标布局与生命周期清理** | `retryBtn` 防连点与 `try/catch`；三列指标 `<=540px`/`<=680px` 栈叠适配；关闭清理定时器 | `[ ]` | **已落地**：`upgrade-modal.ts:346-360` `onClose()` 清理 `_progressTimer` 与 A11y。<br>**GAP-UPG-12 (P1·阻断卡重检)**：`upgrade-modal.ts:560-576` 阻断卡 `retryBtn` 缺 `try/catch`、防连点与 `offsetWidth` 重排。<br>**GAP-UPG-14 (P1·窄屏布局)**：`styles.css:10240-10244` `.pf-upgrade-metrics` 三列定格，缺 `<=540px` / `<=680px` 折行栈叠适配。 |

---

## 四、内环：全栈双层验收报告（Stage 3 · 实测回填）

| 门禁层 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 综合预检（含闭环卫生/双向互链） | `python3 -I scripts/preflight.py` | `[ ]` | 待 `GAP-UPG-01/02/03/08/12/14` 升级切片收口后执行 |
| IPC 路由覆盖 | `node scripts/check_ipc_route_coverage.mjs` | `[ ]` | 待验证 `upgrade --plan/--apply/--heal/--refresh-assets/--rollback` 与 `finalize_*` 路由全绿 |
| Rust Clippy & 全量测试 | `cargo clippy --all-targets && cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `[ ]` | 需补损坏 `paperforge.json` fail-closed、回滚搬回目录、全链路 RAII `exclusive_barrier`、Heal `apply=true`、`finalize_on_parent_exit` 必重启回归 |
| 插件构建、Typecheck、Vitest、Bench | `npm run build && npm run typecheck && env -u PF_PYTHON -u PAPERFORGE_PYTHON_EXE npm run test && npm run bench` | `[ ]` | 需补自动建向量遵守升级屏障、Tab 6 `kernel_storage` 维护区重绘、阻断卡 `retryBtn` 防连点测试 |
| 真实 Chromium 混沌 & 像素核验 | `python3 scripts/dev/run_all_ui_chaos.py` | `[ ]` | 待核验 `PaperForgeUpgradeModal`（正常态 / 损坏配置阻断态 / 大库切分提示态）× `1440 / 680 / 540px` × Dark/Light |

- **真机待确认项**：Windows 11 大库（`>2000` 缓存文件）在 Defender 实时扫描下验证 `defer-heavy-dirs` → `finalize_on_parent_exit` 与失败注入后仍自动重开 Obsidian；真实 v1.5 `System/PaperForge` 老库升级后再一键回滚并验证无损回归原位。

---

## 五、迭代与问题溯源日志（Stage 4 · Living Revision & PDCA Log）

| 日期 | Revision / 版本 | 类型 | 现象或变更原因 | 根因与横向清扫范围 | 回归测试与规范反哺 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 初建活 RFC（拆自 `PF-20261229-fs-vault-upgrade-storage-maintenance`） | 按单一原子职责将 Vault 升级迁移、排他屏障与回滚拆出为独立 `FS-2026-008A` | 完整继承 `8dc0a378` 审计中的对应切片（`GAP-UPG-01/02/03/08` 及 `GAP-UPG-12/14` 升级部分）与全部 `file:line` 锚点 | 待实现切片认领并补齐 Rust / Vitest / Chromium / E2E 回归 | `pending-closure` |
