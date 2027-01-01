---
rfc_id: XC-2026-007-human-sovereign-notes-and-zotero-boundary
title: "用户 .md 笔记主权（D-2/D-3）× Zotero 只读边界 × 升级/回收站写删保护仲裁"
type: xc
tier: T3
status: verifying
owner: "PaperForge Architecture"
created: 2026-12-29
updated: 2026-12-30
target_version: "2.1.14"
pr_or_commit: "22bea4ea"
related_rfcs:
  - XC-2026-003-storage-locks-atomic-io-recovery
  - BE-2026-004C-zotero-readonly-sync-and-easyscholar
  - BE-2026-009C-zero-dependency-skills-hub-and-distribution
  - FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm
  - FS-2026-007B-living-memory-card-and-research-records
  - FS-2026-007C-ocr-version-history-and-restore
  - FS-2026-008A-vault-migration-barrier-and-rollback
  - FS-2026-008B-storage-explorer-trash-orphans-and-repair
  - FS-2026-008C-state-driven-vault-health-and-healing
contracts:
  - "PBC-BASE-ORGANIZER-SSOT"
  - "PBC-ZOTERO-SYNC-INBOX"
  - "RT-002"
  - "RT-009"
  - "LIB-009"
  - "LIB-010"
  - "STO-001"
  - "STO-002"
  - "STO-003"
  - "STO-004"
  - "STO-005"
  - "STO-007"
  - "STO-010"
  - "STO-011"
---

# [XC] 用户 `.md` 笔记主权（D-2/D-3）× Zotero 只读边界 × 升级/回收站写删保护仲裁

```yaml rfc-status
module: "跨模块共享契约"
ceo_summary: "人类 .md 正文主权、Zotero 只读与零 PDF 内嵌写回已全线验证闭环（SCH-005 已达标）；待老库迁移回滚实机验。"
stage: ci_green
owned_paths:
  - "crates/paperforge-daemon/src/org_ops.rs"
  - "crates/paperforge-daemon/src/trash_engine.rs"
  - "crates/paperforge-daemon/src/sync_ops.rs"
release_gates:
  cuj_e2e: ["CUJ-02", "CUJ-08", "CUJ-10"]
  perf_budget: "归档前 diff 复核开销随目标文件线性可控（5,000 篇 < 6s）"
  upgrade_compat: "Zotero 全程只读，老库独有笔记 100% 保护"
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

> **文档类型**：跨切面共享机制 / 多域控制权仲裁契约（Cross-Cutting & Arbitration Contract）。
> **触发条件**：跨 ≥2 个产品域/表面的共享机制，或两份及以上 RFC 对同一状态/手势/数据存在控制权冲突时，**严禁在各功能 RFC 中重复定义**，必须在此建立唯一权威裁决。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)。

---

## 0. 闭环状态总览（一眼可读）

- **✅ 已完成并有自动化验证**：
  - D-2/D-3 人类主权笔记红线（全部认知资产隔离至 Sidecar、`deep-finalize` 与 `note set-flag` 列 0 Frontmatter 外科式更新 + LF/CRLF 保真 + 正文逐字节不变）；Zotero 严格只读边界与 `PF-INBOX` 顶层托管/`zotero_key` 严格优先；`L4b` 版本恢复永不碰 `raw/`/`derived/`；
  - 孤儿清理 `library.prune` 经 `TrashBatch` 可恢复、核心活库保护与 `backups_quarantine` 升级完成门禁、`restore_entries` Vault 边界校验；自动化门禁：Rust Daemon **336/336** + Reconstruct **18/18**、Vitest **112 文件 / 1,471**、Preflight **12/12 PASS**、IPC **87 CLI / 58 RPC / 2 job**、34 份 RFC 卫生与双向互链全绿。
- **✅ Loop 2 源码深审发现与修复闭环（跨受约束消费方汇总：1 P0 + 4 P1 已 100% 闭环）**：
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P0]** `crates/paperforge-daemon/src/vault_world.rs:1380-1522`（消费方 `FS-2026-008B`）：`trash_move` 已落实大小写不敏感 `is_protected_engine_rel`（保护 `embed.db*`、`paperforge.db*`、`legacy-conflicts`）、`canonicalize` 前逐段拒 symlink 并上报 `UNSAFE_PATH`。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P0]** `crates/paperforge-daemon/src/org_ops.rs:150-156, 477-478, 1229-1230, 1567`（消费方 `FS-2026-004B`）：用户 `.md` 笔记 `projects:` 投影与快照写盘已全量切至 `crate::platform::atomic_write_bytes`，根除 Windows 先删原笔记再 rename 的丢失隐患。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P1]** `crates/paperforge-daemon/src/ops_misc.rs:2599-2720`（消费方 `FS-2026-007B`）：`note set-flag` 已保留 Windows UTF-8 BOM（`\u{feff}`）且写错严格返回 `IO_ERROR`。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P1]** `crates/paperforge-daemon/src/query_ops.rs:3320-3522, 4020-4075, 4219-4331`（消费方 `FS-2026-008A`）：`upgrade --rollback` 已校验 `src_rel`/`dst_rel` 仅含 `Component::Normal` 且遇错中止防配置脑裂，`finalize_heavy_cutover_native` 已补记 `moved_dirs`，失败 `apply` 不写 `layout_version: 2`。
  - `✅ 已闭环（Loop 2 修复并单测覆盖）` **[P1]** `crates/paperforge-daemon/src/annotations_ops.rs:521-570` & `crates/paperforge-daemon/src/annotations_batch_ops.rs:343-378`（消费方 `FS-2026-007A`）：未创建 `ws_dir` 强制执行 `Component::Normal` + 最近祖先归属 + 防 symlink 校验。
- **🔲 尚未完成 / 待真机验收与有意边界**：
  - `[ ] 真机物理验收项`：真实合成老库 Windows/Obsidian 实机端到端验证 v1.5 老库 `plan -> apply -> heal -> rollback`、Windows CRLF/BOM 笔记 `note set-flag` 正文零污染与孤儿 `probe -> prune -> trash restore`。
  - **有意不做（Non-Goals / 延后边界）**：底层文件锁/原子 IO/坏文件保护细节归属 `XC-2026-003`；存储浏览器 UI 布局与虚拟列表归属 `FS-2026-008B`。

---

## 一、适用边界与冲突背景（Stage 0）

### 1.1 为什么必须独立成 XC 契约
- **覆盖产品域 / 表面**：Obsidian 项目文件树与 `org.*` 投影（`crates/paperforge-daemon/src/org_ops.rs`）、Zotero 只读同步与 `PF-INBOX` 状态机（`crates/paperforge-daemon/src/sync_ops.rs` / `crates/paperforge-daemon/src/org_ops.rs`）、`note set-flag` 与 `deep-finalize`（`crates/paperforge-daemon/src/ops_misc.rs` / `crates/paperforge-daemon/src/deep_read_ops.rs`）、Living Memory Card 与研究记录 Sidecar（`crates/paperforge-daemon/src/memory_log_ops.rs`）、Vault 升级/回滚/Heavy Cutover（`crates/paperforge-daemon/src/query_ops.rs`）、以及孤儿清理 `library.prune` / `storage.op.start` 回收站与 `backups_quarantine`（`crates/paperforge-daemon/src/probe_ops.rs` / `crates/paperforge-daemon/src/ops_misc.rs` / `crates/paperforge-daemon/src/vault_world.rs` / `crates/paperforge-daemon/src/trash_engine.rs` / `paperforge/plugin/src/views/modals.ts`）。
- **历史分散定义导致的真实事故**：
  1. **Frontmatter 手术误伤用户笔记结构**：`crates/paperforge-daemon/src/ops_misc.rs`（`note set-flag`）硬编码 `\n` 与 `trim_start().starts_with(...)`，导致 Windows `\r\n` 笔记更新静默失败、嵌套缩进 YAML 键被压平到第 0 列，且缺失 `is_symlink_or_reparse` 与 Vault 边界校验（`GAP-ANNO-07`）。
  2. **升级/回滚脑裂与破坏性越界风险**：`upgrade --apply` 忽略 `indexes/exports/backups/cache/logs/state` 搬迁错误仍报 `applied: true`，未校验自定义 `system_dir` 路径穿越；`upgrade --rollback` 仅还原 `paperforge.json` 与 `vault-manifest.json`，不搬回已迁目录且不清 `.migration-journal.json` 导致配置/数据脑裂（`GAP-UPG-01`、`GAP-UPG-02`）。
  3. **孤儿清理与回收站安全红线缺口**：`probe lineage` 读错 `formal-library.json` 路径且 `action run library.prune` 未实现；弹窗文案误宣称「永久移除、不可撤销」（`GAP-UPG-04`）；`trash_move` 漏保护活库 `paperforge.db*`、`vault-manifest.json` 与顶层目录 `indexes`/`ocr`/`ocr/<key>`/`backups`；`backups_quarantine` 未校验升级已完成即允许删除回滚快照（`GAP-UPG-07`）。
  4. **Zotero 与项目树/收件箱边界模糊**：历史实现存在将嵌套子分类 `Work/pf-inbox` 误判为顶层托管冲突、将 `PF-INBOX-2` 误判为用户自定义、或键不匹配时退回同名兄弟匹配的越界风险（`GAP-BASE-10`，Wave 1 已修）。

### 1.2 唯一权威裁决范围与非目标
- **本契约唯一裁决（Authoritative Scope）**：
  1. **D-2 / D-3 人类主权 `.md` 笔记红线**：禁止任何后台流程自动向用户文献主笔记正文注入机器块；仅允许在用户/明确工作流触发下外科式更新顶层 YAML Frontmatter 单一字段（如 `projects:` / `do_ocr` / `analyze` / `deep_reading_status`），必须保留 LF/CRLF 与正文逐字节不变；
  2. **Zotero 严格只读边界**：Obsidian 侧项目文件树永不反向修改或删除 Zotero 集合、数据库或外部附件库；`PF-INBOX` 仅追踪顶层集合并严格以不可变 `zotero_key` 绑定；
  3. **Vault 升级与回滚双向无损边界**：不误接管非 PaperForge 普通笔记库；回滚必须目录与配置完整对称还原；
  4. **删除与清理四重安全红线**：默认不选 → 显式二次确认 → 先入 `TrashBatch` 可还原（永不直删用户笔记/批注/Zotero PDF）→ 清空回收站须长按 900ms 或强确认。
- **明确不裁决（Non-Goals）**：
  - 底层并发写锁、原子 IO 与坏文件保护细节归 [XC-2026-003](XC-2026-003-storage-locks-atomic-io-recovery.md)；
  - 存储浏览器的 CSS 窄屏布局与虚拟列表生命周期归 `FS-2026-008B`。

---

## 二、外环：跨切面唯一契约与控制权仲裁矩阵（Stage 1 · 冻结）

### 2.1 共享机制 / 优先级 / 仲裁总表

| 冲突场景 / 共享触点 | 参与方 A | 参与方 B | 唯一裁决规则（优先级 / 归属权） | 违规兜底与可观测信号 |
| :--- | :--- | :--- | :--- | :--- |
| **用户 `.md` 主笔记正文主权（D-3）** | 批注 / Living Memory Card / 研究记录 / 版本恢复 | 用户文献主笔记 `<KEY>.md` | **正文神圣不可侵**：任何自动化、批注、记忆精炼、研究记录或版本恢复**严禁**自动向 `.md` 正文写入 `<!-- paperforge:memory -->` 等机器区块；仅用户显式点击「复制引用 / 导出」或明确触发的精读脚手架流程可介入 | 全部认知资产隔离落盘于 `<ws>/annotations.jsonl`、`ai/memory-card.json`、`logs/*.jsonl` |
| **YAML Frontmatter 外科式写权（D-2 / `note set-flag`）** | `crates/paperforge-daemon/src/org_ops.rs`（`projects:` 投影）/ `crates/paperforge-daemon/src/ops_misc.rs`（`do_ocr`/`analyze`）/ `crates/paperforge-daemon/src/deep_read_ops.rs`（`deep_reading_status`） | 用户自写 Frontmatter 与笔记正文 | **仅允许精准更新顶层列 0 目标字段**：兼容 `\n` (LF) 与 `\r\n` (CRLF) 及无尾换行闭围栏；严禁使用 `trim_start().starts_with(...)` 误伤嵌套缩进 YAML；必须保证 `---` 闭围栏后全部正文**逐字节零改动**；写入前校验非 symlink 且位于 Vault 边界内 | `crates/paperforge-daemon/src/deep_read_ops.rs:98-162` 为参考实现；`crates/paperforge-daemon/src/ops_misc.rs` 须对齐相同边界与 CRLF 规则 |
| **项目文件树 vs Zotero 分类边界** | Obsidian `org_folders` / `org_memberships` | Zotero SQLite 集合树与外部 PDF 库 | **物理与写权单向解耦**：Zotero 树在 Obsidian 侧**严格只读**（仅单次只读/有界备份读取）；调整项目文件夹永不反写 Zotero，**删项目文件夹永不删除用户笔记/PDF，且 0 向量重建**；文献被移出同步范围时仅以徽标提示并允许经 `addZoteroCollectionToSyncScope` 一键加回合法 Zotero Key | 禁止任何清理/同步/升级流程删除或修改 Zotero 外部附件 |
| **`PF-INBOX` 托管集合归属权** | 系统自动绑定 `pf-inbox` / `PF-INBOX` | 用户自建集合（嵌套或同名） | 仅检查**顶层**集合（不误判嵌套 `Work/pf-inbox`）；遇顶层非托管 `pf-inbox` 自动升级为 `PF-INBOX`（或 `PF-INBOX-2..99`）且不误标 `user_override=1`；一旦绑定，**严格凭不可变 `zotero_key` 追踪改名与删除**（键不匹配时严禁退回同名兄弟匹配） | 尊重用户显式自定义集合（`user_override=1`） |
| **普通非 PaperForge 库防误触 & 升级回滚完整性** | `upgrade --plan` / `--apply` / `--rollback` | 用户普通笔记库 / 老版 v1.x PaperForge 库 | 无 Tier1/Tier2 证据的 `fresh_or_foreign` 普通库**零打扰、零改写**；老库 `apply` 必须先验证完整回滚快照成功才允许迁移动作（任一子目录搬迁失败立即报错不得伪报 `applied: true`）；`rollback` 必须**对称还原 `paperforge.json` + `vault-manifest.json` + 全部已搬迁目录并清理 `.migration-journal.json`** | 校验自定义 `system_dir` 防止路径穿越 |
| **孤儿清理 & 历史备份清理保护边界** | `library.prune` / `backups_quarantine` | 用户笔记 / 批注 / 升级回滚能力 | 孤儿清单仅含无活跃引用的派生工作区，**默认全不勾选**、二次确认后经 `TrashBatch` 移入 `.paperforge/trash/`（**UI 严禁误标「永久移除」**）；`backups_quarantine` **必须在后端强制校验**无 `heal_pending` / `heavy_cutover_pending` / 进行中 `.migration-journal.json` 且 `paperforge.db` 存在后方可放行 | 违反资格条件返回 `BACKUP_CLEANUP_BLOCKED`；部分失败留在弹窗原地重试 |
| **回收站保护白名单与彻底清空门槛** | `storage.op.start("trash_move" \| "trash_purge")` | 核心活体数据 & `backups/legacy-conflicts/` | **强白名单拒删**：后端强制拒绝 `indexes/paperforge.db*`、`indexes/annotations.db*`、`vault-manifest.json`、顶层 `indexes`/`ocr`/`ocr/<key>`/`backups`/`trash`、`backups/legacy-conflicts`、`ocr/<key>/{raw,canonical,json}` 及其祖先/越界路径；彻底清空回收站**必须走 900ms 长按确认或默认聚焦「取消」的强确认弹窗** | 拦截返回 `UNSAFE_PATH` / `PATH_ESCAPE` |
| **展示层版本恢复边界（L4b）** | `versions restore` / `reset-live` | OCR `raw/` 与 `derived/` 权威事实 | 严格限定 `restore.display_only`：仅原子覆写 `<ocr>/<KEY>/render/fulltext.md` 与 `meta.json.restore_provenance`，`raw/` 与 `derived/` **永久只读不可变** | 见 [FS-2026-007C](FS-2026-007C-ocr-version-history-and-restore.md) |

### 2.2 全生命周期不变量（Invariants）
1. **D-3 正文零污染不变量**：除用户显式操作（导出/复制引用/主动脚手架）外，任意后台作业与 AI 工具绝不得改写 `.md` 笔记正文哪怕 1 个字节。
2. **D-2 Frontmatter 保真不变量**：外科式修改 Frontmatter 必须保留原始换行符（LF/CRLF）、保留全部其他字段及嵌套缩进、校验目标为 Vault 内非符号链接文件。
3. **Zotero 零写入不变量**：PaperForge Daemon 与插件对 Zotero 数据库及外部附件目录保持严格只读，零写锁、零反向删改。
4. **升级可逆与零脑裂不变量**：任意 `upgrade --apply` 必须 Fail-Closed 创建可验证快照；`upgrade --rollback` 必须完整恢复配置与全部目录至升级前一致态；清理升级备份在升级闭环前一律禁止。
5. **四重破坏性防护不变量**：所有删除类入口（孤儿剪枝、缓存清理、备份隔离、文件移入回收站）遵守「默认未选 → 二次确认 → 先入 `TrashBatch` 可恢复 → 清空需强确认」；活库 DB、批注库、冲突留存目录与 Tier-0 OCR 原件永不可经回收站移走。
6. **删除项目文件夹不伤资产不变量**：`org.folder.delete` 只清除 `org_folders` / `org_memberships` 记录并更新受影响笔记 `projects:` 标签，绝不删除 Markdown 笔记、PDF 或触发向量重建。

### 2.3 受约束的关联 RFC 双向互链清单

| 关联 RFC ID | 角色（生产者 / 消费者 / 仲裁方） | 必须遵守的本契约条款 |
| :--- | :--- | :--- |
| `XC-2026-003-storage-locks-atomic-io-recovery` | 底层支撑方 | 为本契约提供顾问锁、`atomic_write_bytes`、`exclusive_barrier`、`TrashBatch` 原子机制与 `is_symlink_or_reparse` 校验 |
| `FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm` | 参与方 A | `org.folder.delete` 永不删笔记/PDF；`projects:` 外科式投影；`PF-INBOX` 顶层防冲突与 `zotero_key` 严格优先 |
| `BE-2026-004C-zotero-readonly-sync-and-easyscholar` | 参与方 B | Zotero SQLite 严格只读/在线备份读取；不反向修改 Zotero 集合或附件；超范围文献不烧配额 |
| `FS-2026-007B-living-memory-card-and-research-records` | 生产者 | 严守 D-3 洁净笔记铁律（记忆与研究记录仅写 Sidecar）；`note set-flag` 兼容 CRLF、不伤嵌套 YAML 且校验边界 |
| `FS-2026-008A-vault-migration-barrier-and-rollback` | 参与方 A | `fresh_or_foreign` 零打扰；Fail-Closed 快照与子目录搬迁错误上抛；`rollback` 完整搬回目录并清 `.migration-journal.json`；防自定义 `system_dir` 穿越 |
| `FS-2026-008B-storage-explorer-trash-orphans-and-repair` | 参与方 A | `probe lineage` 读规范路径 + `library.prune` 入 `TrashBatch`；弹窗修正回收站语义；`trash_move` 强白名单保护；`backups_quarantine` 后端资格校验 |

---

## 三、中环：全仓落地与横向对齐台账（Stage 2 · 实时同步）

| # | 契约条款 / 共享基础设施 | 关键核验点 | 状态 | 源码锚点与对齐说明 |
| :-: | :--- | :--- | :-: | :--- |
| **X1** | **Zotero 只读同步、`PF-INBOX` 状态机与 `addZoteroCollectionToSyncScope`** | 仅顶层匹配、防误标 `user_override`、`zotero_key` 严格优先、单次只读 Zotero、项目删除不伤笔记 | `✅` | **GAP-BASE-05/10 已清零**：`crates/paperforge-daemon/src/org_ops.rs:97-102, 531-568, 777-801, 1143-1179`、`paperforge/plugin/src/main.ts`（`addZoteroCollectionToSyncScope` 失败回滚） |
| **X2** | **`deep-finalize` D-3 洁净笔记参考实现与 L4b 边界** | 保留 LF/CRLF 与正文逐字节不变、校验 symlink 与 `zotero_key`；`crates/paperforge-daemon/src/versions_ops.rs` 不碰 `raw/`/`derived/` | `✅` | `crates/paperforge-daemon/src/deep_read_ops.rs:98-162`、`crates/paperforge-daemon/src/versions_ops.rs:68-96, 581-591` |
| **X3** | **`note set-flag` CRLF / 嵌套 YAML / 边界校验收口** | 支持 `\r\n` 与无尾换行闭围栏；仅匹配列 0 键；校验非 symlink 与 Vault 边界 | `✅` | **GAP-ANNO-07 已清零**：`crates/paperforge-daemon/src/ops_misc.rs`（`note set-flag` 加 `paperforge.db.write.lock` + `busy_timeout`、symlink/Vault 边界校验、CRLF 保真、EOF `---` 支持、列 0 YAML 键精准匹配）；测：Rust 325/325 |
| **X4** | **升级搬迁错误上抛、防穿越与对称回滚** | 取消 `let _ = move_legacy_engine_subdir` 吞错；校验 `prior_custom_sys_dir`；`rollback` 对称还原目录并清 `.migration-journal.json`；`upgrade --heal` 真实 `apply=true`；修 `legacy_rel` 残留 | `✅` | **GAP-UPG-01/02 已清零**：`crates/paperforge-daemon/src/query_ops.rs`（无旧目录清除残留 `legacy_rel`、`config.corrupt_json` 报入 `category_c_tamper`、损坏配置/备份失败/不安全 `system_dir` fail-closed、透传 `move_legacy_engine_subdir` 错误并记 `moved_dirs`、`upgrade --heal` 实执 `apply=true`、`upgrade --rollback` 对称还原目录并清 `.migration-journal.json`）；测：Rust 325/325 |
| **X5** | **孤儿检测规范路径、`library.prune` 与诚实回收站文案** | `probe lineage` 读 `indexes/formal-library.json` + SQLite `papers` 并返完整元数据；实现 `action run library.prune` 走 `TrashBatch`；弹窗修正为回收站可恢复语义并带 `has_pdf` | `✅` | **GAP-UPG-04a/04b/12 已清零**：`crates/paperforge-daemon/src/probe_ops.rs:2896-2925`（优先读 `indexes/formal-library.json`）、`crates/paperforge-daemon/src/ops_misc.rs`（原生 `library.prune` 将孤儿 OCR 目录移入 `TrashBatch`）、`paperforge/plugin/src/views/modals.ts:279-315, 349, 387-470, 568-645`（诚实可恢复回收站文案、保留 `has_pdf`/`citation_key`/`authors`/`year`、0 孤儿正向 Notice、`_pruning`/`_closed` 防护）；测：Rust 325/325 + `wave2-settings-upgrade-closed-loop.test.ts` + `modals.test.ts` |
| **X6** | **核心活库白名单、防越界还原与备份清理资格门禁** | `trash_move` 拒删 `paperforge.db*`/`vault-manifest.json`/顶层目录；`restore_entries` 校验 Vault 边界与防 symlink；`backups_quarantine` 校验升级完成状态 | `✅` | **GAP-UPG-07 已清零**：`crates/paperforge-daemon/src/vault_world.rs`（`backups_cleanup_blocked_reason` 在 `snapshot_json` 与 `backups_quarantine` 双重强校验、`trash_move` 强保护核心 DB/manifest/顶层目录）、`crates/paperforge-daemon/src/trash_engine.rs`（`restore_entries` 强制 Vault 边界 + `symlink_metadata` + manifest 重写错误上抛）；测：Rust 325/325 |

---

## 四、内环：自动化门禁与回归验收（Stage 3 · 实测回填）

| 门禁 / 回归测试 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 闭环卫生与双向互链校验 | `python3 -I scripts/check_closed_loop_hygiene.py` | `✅` | 全量 34 份活 RFC 阶段闸门、双向互链、CSS 与 L3 词表门禁 PASS |
| Wave 1+2 Zotero 只读与 `PF-INBOX` 单测 | `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `✅` | Wave 2 已验证：`325/325` Rust 测试通过（含 `org_ops`、`sync_ops`、`note set-flag`、升级对称回滚、`library.prune`、`trash_move` 白名单、`backups_quarantine`）；插件侧 `1,467/1,467` Vitest PASS |
| 真实合成老库升级/回滚/孤儿恢复 E2E | `python3 scripts/ci_real_e2e.py` | `[ ]` | 待真机 Windows/Obsidian 实库环境验证 v1.5 老库 `plan -> apply -> heal -> rollback` 与孤儿 `probe -> prune -> trash restore` |

### 6 维边缘场景与盲区审查清单

| 审查维度 | 状态 | 实证锚点与审查结论 |
| :--- | :-: | :--- |
| **1. 并发 / 竞态 / 重入** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | `ExclusiveBarrierGuard` + 全局 CLI/storage 写拦截与 `paperforge.db.write.lock` 已闭环；`vault_world.rs:1298-1309` `backups_quarantine` 已传实时屏障、`storage-explorer.ts:1808-1848` 已改 `Boolean(rep.barrier_active)`（归属 `FS-2026-008B`）。 |
| **2. 异常 / 坏数据 / 降级回退** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | 损坏 `paperforge.json` 与坏 Sidecar fail-closed 已闭环；`query_ops.rs:4219-4331` 回滚遇错中止防配置脑裂、`ops_misc.rs:2599-2720` 写错上抛 `IO_ERROR`、`trash_engine.rs:552-1263` 原子清单写盘全部闭环。 |
| **3. Windows 平台专项风险** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | CRLF 保留与重解析点检测已落地；`vault_world.rs:1380-1522` 大小写不敏感白名单、`ops_misc.rs:2599-2720` UTF-8 BOM 保真与 `org_ops.rs:150-156,1567` 原子 `.md` 写入已全部闭环；真机老库/BOM E2E 待实测。 |
| **4. 规模 / 内存 / 性能边界** | ✅ 已闭环 | Zotero 单次只读查询、`org.folder.delete` 0 向量重建、回滚快照增量记录 O(1) 同卷 rename。 |
| **5. UX / CJK / IME / 键盘 / 诚实文案** | ✅ 已闭环 | 孤儿清理弹窗修正为可恢复回收站语义、四重破坏性确认（默认不选/二次确认/先入回收站/900ms 长按清空）与普通库零打扰全部落地。 |
| **6. 安全 / 边界 / 隐私隔离** | `✅ 已闭环（Loop 2 修复并单测覆盖）` | Zotero 严格只读与 `L4b` 只改展示层已严守；`vault_world.rs:1380-1522`（`embed.db`/symlink/大小写）、`query_ops.rs:4219-4331`（回滚 `src_rel`/`dst_rel` 越界）与 `annotations_{ops,batch_ops}.rs`（未建 `ws_dir` 越界）全部闭环。 |

---

## 五、迭代与仲裁演进日志（Stage 4 · Living Revision Log）

| 日期 | Revision | 类型 | 变更或裁决原因 | 受影响 RFC 范围 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 初建契约 | 抽离用户 `.md` 笔记主权（D-2/D-3）、Zotero 严格只读边界、升级对称回滚与回收站四重写删保护唯一仲裁契约 | `XC-2026-003`, `FS-2026-004B`, `BE-2026-004C`, `FS-2026-007B`, `FS-2026-008A`, `FS-2026-008B` | `22bea4ea` |
| 2026-12-29 | `v1.1-wave2` | Wave 2 收口转 `verifying` | 闭环 `X3`～`X6`（`GAP-ANNO-07`、`GAP-UPG-01/02/04a/04b/07/12`），保留真机 E2E `[ ]`；回填 `325/325` Rust、`1,467/1,467` Vitest、`87 CLI / 50 RPC / 2 job` IPC 门禁 | `XC-2026-003`, `FS-2026-007B`, `FS-2026-008A`, `FS-2026-008B` | `22bea4ea` |
| 2026-12-30 | `v1.2-loop2` | Loop 2 源码深审与盲区建档 | 新增 `## 0` 闭环总览与 6 维审查清单；汇总消费方 P0/P1 主权与写删边界盲区（均已于 `v1.3-loop2-closed` 闭环） | `FS-2026-004B`, `FS-2026-007A`, `FS-2026-007B`, `FS-2026-008A`, `FS-2026-008B`, `XC-2026-003` | `22bea4ea` |
| 2026-12-30 | `v1.3-loop2-closed` | Loop 2 盲区修复闭环 | 闭环全部消费方主权与写删边界盲区（`vault_world.rs:1380-1522`、`org_ops.rs:150-156,1567`、`ops_misc.rs:2599-2720`、`query_ops.rs:3320-3522,4020-4075,4219-4331`、`annotations_{ops,batch_ops}.rs`）；Rust **336/336** + Reconstruct **18/18** + Vitest **112 文件 / 1,471** + Preflight **12/12** 全绿 | `FS-2026-004B`, `FS-2026-007A`, `FS-2026-007B`, `FS-2026-008A`, `FS-2026-008B`, `XC-2026-003` | `working-tree` |
