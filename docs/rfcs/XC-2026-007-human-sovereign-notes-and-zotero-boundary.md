---
rfc_id: XC-2026-007-human-sovereign-notes-and-zotero-boundary
title: "用户 .md 笔记主权（D-2/D-3）× Zotero 只读边界 × 升级/回收站写删保护仲裁"
type: xc
tier: T3
status: verifying
owner: "PaperForge Architecture"
created: 2026-12-29
updated: 2026-12-29
target_version: "2.1.14"
pr_or_commit: "pending-closure"
related_rfcs:
  - XC-2026-003-storage-locks-atomic-io-recovery
  - FS-2026-004B-sqlite-organizer-and-pf-inbox-fsm
  - BE-2026-004C-zotero-readonly-sync-and-easyscholar
  - FS-2026-007B-living-memory-card-and-research-records
  - FS-2026-008A-vault-migration-barrier-and-rollback
  - FS-2026-008B-storage-explorer-trash-orphans-and-repair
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
---

# [XC] 用户 `.md` 笔记主权（D-2/D-3）× Zotero 只读边界 × 升级/回收站写删保护仲裁

> **文档类型**：跨切面共享机制 / 多域控制权仲裁契约（Cross-Cutting & Arbitration Contract）。
> **触发条件**：跨 ≥2 个产品域/表面的共享机制，或两份及以上 RFC 对同一状态/手势/数据存在控制权冲突时，**严禁在各功能 RFC 中重复定义**，必须在此建立唯一权威裁决。
> 流程规范见 [docs/DEVELOPMENT-WORKFLOW.md](../DEVELOPMENT-WORKFLOW.md)。

---

## 一、适用边界与冲突背景（Stage 0）

### 1.1 为什么必须独立成 XC 契约
- **覆盖产品域 / 表面**：Obsidian 项目文件树与 `org.*` 投影（`org_ops.rs`）、Zotero 只读同步与 `PF-INBOX` 状态机（`sync_ops.rs` / `org_ops.rs`）、`note set-flag` 与 `deep-finalize`（`ops_misc.rs` / `deep_read_ops.rs`）、Living Memory Card 与研究记录 Sidecar（`memory_log_ops.rs`）、Vault 升级/回滚/Heavy Cutover（`query_ops.rs`）、以及孤儿清理 `library.prune` / `storage.op.start` 回收站与 `backups_quarantine`（`probe_ops.rs` / `ops_misc.rs` / `vault_world.rs` / `trash_engine.rs` / `modals.ts`）。
- **历史分散定义导致的真实事故**：
  1. **Frontmatter 手术误伤用户笔记结构**：`ops_misc.rs`（`note set-flag`）硬编码 `\n` 与 `trim_start().starts_with(...)`，导致 Windows `\r\n` 笔记更新静默失败、嵌套缩进 YAML 键被压平到第 0 列，且缺失 `is_symlink_or_reparse` 与 Vault 边界校验（`GAP-ANNO-07`）。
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
| **YAML Frontmatter 外科式写权（D-2 / `note set-flag`）** | `org_ops.rs`（`projects:` 投影）/ `ops_misc.rs`（`do_ocr`/`analyze`）/ `deep_read_ops.rs`（`deep_reading_status`） | 用户自写 Frontmatter 与笔记正文 | **仅允许精准更新顶层列 0 目标字段**：兼容 `\n` (LF) 与 `\r\n` (CRLF) 及无尾换行闭围栏；严禁使用 `trim_start().starts_with(...)` 误伤嵌套缩进 YAML；必须保证 `---` 闭围栏后全部正文**逐字节零改动**；写入前校验非 symlink 且位于 Vault 边界内 | `deep_read_ops.rs:98-162` 为参考实现；`ops_misc.rs` 须对齐相同边界与 CRLF 规则 |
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
| **X1** | **Zotero 只读同步、`PF-INBOX` 状态机与 `addZoteroCollectionToSyncScope`** | 仅顶层匹配、防误标 `user_override`、`zotero_key` 严格优先、单次只读 Zotero、项目删除不伤笔记 | `✅` | **GAP-BASE-05/10 已清零**：`org_ops.rs:97-102, 531-568, 777-801, 1143-1179`、`main.ts`（`addZoteroCollectionToSyncScope` 失败回滚） |
| **X2** | **`deep-finalize` D-3 洁净笔记参考实现与 L4b 边界** | 保留 LF/CRLF 与正文逐字节不变、校验 symlink 与 `zotero_key`；`versions_ops.rs` 不碰 `raw/`/`derived/` | `✅` | `crates/paperforge-daemon/src/deep_read_ops.rs:98-162`、`versions_ops.rs:68-96, 581-591` |
| **X3** | **`note set-flag` CRLF / 嵌套 YAML / 边界校验收口** | 支持 `\r\n` 与无尾换行闭围栏；仅匹配列 0 键；校验非 symlink 与 Vault 边界 | `✅` | **GAP-ANNO-07 已清零**：`ops_misc.rs`（`note set-flag` 加 `paperforge.db.write.lock` + `busy_timeout`、symlink/Vault 边界校验、CRLF 保真、EOF `---` 支持、列 0 YAML 键精准匹配）；测：Rust 325/325 |
| **X4** | **升级搬迁错误上抛、防穿越与对称回滚** | 取消 `let _ = move_legacy_engine_subdir` 吞错；校验 `prior_custom_sys_dir`；`rollback` 对称还原目录并清 `.migration-journal.json`；`upgrade --heal` 真实 `apply=true`；修 `legacy_rel` 残留 | `✅` | **GAP-UPG-01/02 已清零**：`query_ops.rs`（无旧目录清除残留 `legacy_rel`、`config.corrupt_json` 报入 `category_c_tamper`、损坏配置/备份失败/不安全 `system_dir` fail-closed、透传 `move_legacy_engine_subdir` 错误并记 `moved_dirs`、`upgrade --heal` 实执 `apply=true`、`upgrade --rollback` 对称还原目录并清 `.migration-journal.json`）；测：Rust 325/325 |
| **X5** | **孤儿检测规范路径、`library.prune` 与诚实回收站文案** | `probe lineage` 读 `indexes/formal-library.json` + SQLite `papers` 并返完整元数据；实现 `action run library.prune` 走 `TrashBatch`；弹窗修正为回收站可恢复语义并带 `has_pdf` | `✅` | **GAP-UPG-04a/04b/12 已清零**：`probe_ops.rs:2896-2925`（优先读 `indexes/formal-library.json`）、`ops_misc.rs`（原生 `library.prune` 将孤儿 OCR 目录移入 `TrashBatch`）、`modals.ts:279-315, 349, 387-470, 568-645`（诚实可恢复回收站文案、保留 `has_pdf`/`citation_key`/`authors`/`year`、0 孤儿正向 Notice、`_pruning`/`_closed` 防护）；测：Rust 325/325 + `wave2-settings-upgrade-closed-loop.test.ts` + `modals.test.ts` |
| **X6** | **核心活库白名单、防越界还原与备份清理资格门禁** | `trash_move` 拒删 `paperforge.db*`/`vault-manifest.json`/顶层目录；`restore_entries` 校验 Vault 边界与防 symlink；`backups_quarantine` 校验升级完成状态 | `✅` | **GAP-UPG-07 已清零**：`vault_world.rs`（`backups_cleanup_blocked_reason` 在 `snapshot_json` 与 `backups_quarantine` 双重强校验、`trash_move` 强保护核心 DB/manifest/顶层目录）、`trash_engine.rs`（`restore_entries` 强制 Vault 边界 + `symlink_metadata` + manifest 重写错误上抛）；测：Rust 325/325 |

---

## 四、内环：自动化门禁与回归验收（Stage 3 · 实测回填）

| 门禁 / 回归测试 | 执行命令 | 状态 | 实测结果摘要 |
| :--- | :--- | :-: | :--- |
| 闭环卫生与双向互链校验 | `python3 -I scripts/check_closed_loop_hygiene.py` | `[ ]` | 待本批 31/31 RFC 状态同步后统一复跑校验双向互链对称性 |
| Wave 1+2 Zotero 只读与 `PF-INBOX` 单测 | `cargo test --manifest-path crates/paperforge-daemon/Cargo.toml -- --test-threads=1` | `✅` | Wave 2 已验证：`325/325` Rust 测试通过（含 `org_ops`、`sync_ops`、`note set-flag`、升级对称回滚、`library.prune`、`trash_move` 白名单、`backups_quarantine`）；插件侧 `1,467/1,467` Vitest PASS |
| 真实合成老库升级/回滚/孤儿恢复 E2E | `python3 scripts/ci_real_e2e.py` | `[ ]` | 待真机 Windows/Obsidian 实库环境验证 v1.5 老库 `plan -> apply -> heal -> rollback` 与孤儿 `probe -> prune -> trash restore` |

---

## 五、迭代与仲裁演进日志（Stage 4 · Living Revision Log）

| 日期 | Revision | 类型 | 变更或裁决原因 | 受影响 RFC 范围 | Commit / PR |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-29 | `v1.0` | 初建契约 | 抽离用户 `.md` 笔记主权（D-2/D-3）、Zotero 严格只读边界、升级对称回滚与回收站四重写删保护唯一仲裁契约 | `XC-2026-003`, `FS-2026-004B`, `BE-2026-004C`, `FS-2026-007B`, `FS-2026-008A`, `FS-2026-008B` | `pending-closure` |
| 2026-12-29 | `v1.1-wave2` | Wave 2 收口转 `verifying` | 闭环 `X3`～`X6`（`GAP-ANNO-07`、`GAP-UPG-01/02/04a/04b/07/12`），保留真机 E2E `[ ]`；回填 `325/325` Rust、`1,467/1,467` Vitest、`87 CLI / 50 RPC / 2 job` IPC 门禁 | `XC-2026-003`, `FS-2026-007B`, `FS-2026-008A`, `FS-2026-008B` | `pending-closure` |
